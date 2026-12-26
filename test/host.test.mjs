import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { apply } from '../index.js'

const tempDirs = []
const servers = []

async function makeTempDir(prefix = 'dsh-wst-test-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function mountHost(workspaces) {
  const byId = new Map(workspaces.map((ws) => [ws.id, ws]))
  const created = []
  let registered = null

  const registry = {
    get: (id) => byId.get(id),
    create: async (targetPath) => {
      const ws = { id: 'ws-child-' + (created.length + 1), path: targetPath }
      created.push(ws)
      byId.set(ws.id, ws)
      return ws
    },
  }

  const webServer = {
    register: (route) => {
      registered = route
      return () => { registered = null }
    },
  }

  const ctx = {
    inject: (_deps, fn) => {
      fn({
        webServer,
        workspaceRegistry: registry,
        effect: (setup) => { setup() },
      })
    },
  }

  apply(ctx)
  assert.ok(registered !== null, 'host plugin should register route')
  assert.equal(registered.kind, 'prefix')
  assert.equal(registered.path, '/dsh-workspace-nest')

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    if (pathname.startsWith(registered.path)) {
      Promise.resolve(registered.handler(req, res)).catch((err) => {
        if (!res.headersSent) res.writeHead(500)
        res.end(String(err))
      })
      return
    }
    res.writeHead(404)
    res.end('outside prefix')
  })
  servers.push(server)
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  return { baseUrl, created, byId }
}

async function postJson(url, body, raw = false) {
  const payload = raw ? body : JSON.stringify(body)
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: payload,
  })
  const json = await response.json()
  return { status: response.status, body: json }
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()
    await new Promise((resolveClose) => s.close(resolveClose))
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()
    await rm(d, { recursive: true, force: true })
  }
})

describe('host /dsh-workspace-nest/create route', () => {
  it('rejects non-POST methods with 405 and unknown subpaths with 404', async () => {
    const parent = await makeTempDir()
    const { baseUrl } = await mountHost([{ id: 'p1', path: parent }])

    const getRes = await fetch(baseUrl + '/dsh-workspace-nest/create')
    assert.equal(getRes.status, 405)
    assert.equal((await getRes.json()).ok, false)

    const unknownRes = await postJson(baseUrl + '/dsh-workspace-nest/other', {
      workspaceId: 'p1',
      name: 'sub',
    })
    assert.equal(unknownRes.status, 404)
    assert.equal(unknownRes.body.ok, false)
  })

  it('creates a child workspace directory with marker file and is idempotent', async () => {
    const parent = await makeTempDir()
    const { baseUrl, created } = await mountHost([{ id: 'p1', path: parent }])

    const first = await postJson(baseUrl + '/dsh-workspace-nest/create', {
      workspaceId: 'p1',
      name: '  alpha  ',
    })
    assert.equal(first.status, 200)
    assert.equal(first.body.ok, true)
    assert.equal(first.body.created, true)
    assert.equal(first.body.path, resolve(join(parent, 'alpha')))
    assert.equal(created.length, 1)

    const marker = await readFile(join(parent, 'alpha', '.dsh-workspace-nest'), 'utf8')
    assert.equal(marker, '')

    const second = await postJson(baseUrl + '/dsh-workspace-nest/create', {
      workspaceId: 'p1',
      name: 'alpha',
    })
    assert.equal(second.status, 200)
    assert.equal(second.body.ok, true)
    assert.equal(second.body.created, false)
  })

  it('handles non-canonical parent paths (trailing slash, mixed separators)', async () => {
    const parent = await makeTempDir()
    const nonCanonical = parent.replace(/\\/g, '/') + '/'
    const { baseUrl } = await mountHost([{ id: 'p1', path: nonCanonical }])

    const res = await postJson(baseUrl + '/dsh-workspace-nest/create', {
      workspaceId: 'p1',
      name: 'child-dir',
    })
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    assert.equal(res.body.created, true)
    assert.equal((await stat(join(parent, 'child-dir'))).isDirectory(), true)
  })

  it('rejects invalid JSON, non-object bodies, oversized bodies, and bad ids/names', async () => {
    const parent = await makeTempDir()
    const { baseUrl } = await mountHost([{ id: 'p1', path: parent }])

    const invalidJson = await postJson(baseUrl + '/dsh-workspace-nest/create', '{bad', true)
    assert.equal(invalidJson.status, 400)
    assert.equal(invalidJson.body.ok, false)

    for (const badBody of ['null', '[]', '"text"', '42']) {
      const res = await postJson(baseUrl + '/dsh-workspace-nest/create', badBody, true)
      assert.equal(res.status, 400, `expected 400 for body ${badBody}`)
      assert.equal(res.body.ok, false)
    }

    const tooBig = await postJson(baseUrl + '/dsh-workspace-nest/create', {
      workspaceId: 'p1',
      name: 'a'.repeat(5000),
    })
    assert.equal(tooBig.status, 413)
    assert.equal(tooBig.body.ok, false)

    for (const badId of ['', '   ', 'missing']) {
      const res = await postJson(baseUrl + '/dsh-workspace-nest/create', {
        workspaceId: badId,
        name: 'valid',
      })
      assert.equal(res.status, 400, `expected 400 for workspaceId ${JSON.stringify(badId)}`)
      assert.equal(res.body.ok, false)
    }

    for (const badName of ['', '   ', '.', '..', 'a/b', 'a\\b', 'a\u0000b', 'a\nb']) {
      const res = await postJson(baseUrl + '/dsh-workspace-nest/create', {
        workspaceId: 'p1',
        name: badName,
      })
      assert.equal(res.status, 400, `expected 400 for name ${JSON.stringify(badName)}`)
      assert.equal(res.body.ok, false)
    }
  })

  it('rejects existing regular file, missing parent dir, and symlinks', async (t) => {
    const parent = await makeTempDir()
    const outside = await makeTempDir('dsh-wst-out-')
    const missingParent = join(parent, 'does-not-exist')
    await writeFile(join(parent, 'file-target'), 'x')

    const { baseUrl } = await mountHost([
      { id: 'p1', path: parent },
      { id: 'p-missing', path: missingParent },
    ])

    const fileRes = await postJson(baseUrl + '/dsh-workspace-nest/create', {
      workspaceId: 'p1',
      name: 'file-target',
    })
    assert.equal(fileRes.status, 400)
    assert.equal(fileRes.body.ok, false)

    const missingRes = await postJson(baseUrl + '/dsh-workspace-nest/create', {
      workspaceId: 'p-missing',
      name: 'sub',
    })
    assert.equal(missingRes.status, 400)
    assert.equal(missingRes.body.ok, false)
    const recreated = await stat(missingParent).then(() => true, () => false)
    assert.equal(recreated, false, 'must not recreate a deleted parent directory')

    const linkPath = join(parent, 'escape-link')
    let symlinkCreated = false
    try {
      await symlink(outside, linkPath, 'dir')
      symlinkCreated = true
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
        t.diagnostic('skipping symlink assertion: OS denied symlink creation')
      } else {
        throw err
      }
    }
    if (symlinkCreated) {
      const linkRes = await postJson(baseUrl + '/dsh-workspace-nest/create', {
        workspaceId: 'p1',
        name: 'escape-link',
      })
      assert.equal(linkRes.status, 400)
      assert.equal(linkRes.body.ok, false)
    }
  })
})
