import { access, lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { markerFromContent } from '../src/ptc-marker.ts'
import { createHost, executeTool } from './host.ts'

let ctx: Context | undefined
const roots: string[] = []

afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-file-review-capture-'))
  roots.push(root)
  return root
}

describe('工具文件变更记录', () => {
  it('记录原生 write 工具创建文件的内容和权限', async () => {
    const root = await workspace()
    const host = await createHost(root)
    ctx = host.ctx
    const { callId, result } = await executeTool(ctx, host.agent, 'write', {
      file_path: 'created.txt',
      content: 'created',
    })
    expect(result.isError).toBe(false)
    const mode = (await lstat(join(root, 'created.txt'))).mode & 0o777
    expect(
      markerFromContent(result.content, { rootCallId: callId, subCallId: callId })?.files,
    ).toEqual([
      {
        path: 'created.txt',
        source: 'result',
        diffs: [
          {
            path: 'created.txt',
            oldText: null,
            newText: 'created',
            oldStart: 1,
            newStart: 1,
            lifecycle: { kind: 'create', mode },
          },
        ],
      },
    ])
    expect(await readFile(join(root, 'created.txt'), 'utf8')).toBe('created')
  })

  it('记录 apply_patch 删除文件之前的内容和权限', async () => {
    const root = await workspace()
    await writeFile(join(root, 'deleted.txt'), 'deleted', { mode: 0o600 })
    const host = await createHost(root)
    ctx = host.ctx
    const { callId, result } = await executeTool(ctx, host.agent, 'apply_patch', {
      input: '*** Begin Patch\n*** Delete File: deleted.txt\n*** End Patch',
    })
    expect(result.isError).toBe(false)
    expect(
      markerFromContent(result.content, { rootCallId: callId, subCallId: callId })?.files,
    ).toEqual([
      {
        path: 'deleted.txt',
        source: 'result',
        diffs: [
          {
            path: 'deleted.txt',
            oldText: 'deleted',
            newText: '',
            oldStart: 1,
            newStart: 1,
            lifecycle: { kind: 'delete', mode: 0o600 },
          },
        ],
      },
    ])
    await expect(access(join(root, 'deleted.txt'))).rejects.toThrow()
  })

  it('记录准确的插入和删除行号，并在差异块之间保留最多五行未修改内容', async () => {
    const root = await workspace()
    const before =
      [
        'repeat',
        'lead-1',
        'lead-2',
        'lead-3',
        'lead-4',
        'lead-5',
        'lead-6',
        'lead-7',
        'lead-8',
        'lead-9',
        'lead-10',
        'lead-11',
        'repeat',
        'five-1',
        'five-2',
        'five-3',
        'five-4',
        'five-5',
        'second-old',
        'gap-1',
        'gap-2',
        'gap-3',
        'gap-4',
        'gap-5',
        'gap-6',
        'gap-7',
        'gap-8',
        'gap-9',
        'gap-10',
        'gap-11',
        'gap-12',
        'distant-old',
        'tail',
      ].join('\n') + '\n'
    const after =
      [
        'inserted',
        'repeat',
        'lead-1',
        'lead-2',
        'lead-3',
        'lead-4',
        'lead-5',
        'lead-6',
        'lead-7',
        'lead-8',
        'lead-9',
        'lead-10',
        'lead-11',
        'changed',
        'five-1',
        'five-2',
        'five-3',
        'five-4',
        'five-5',
        'second-new',
        'gap-1',
        'gap-2',
        'gap-3',
        'gap-4',
        'gap-5',
        'gap-6',
        'gap-7',
        'gap-8',
        'gap-9',
        'gap-10',
        'gap-11',
        'gap-12',
        'tail',
      ].join('\n') + '\n'
    await writeFile(join(root, 'edited.txt'), before)
    const host = await createHost(root)
    ctx = host.ctx
    const { callId, result } = await executeTool(ctx, host.agent, 'write', {
      file_path: 'edited.txt',
      content: after,
    })
    expect(result.isError).toBe(false)
    expect(
      markerFromContent(result.content, { rootCallId: callId, subCallId: callId })?.files,
    ).toEqual([
      {
        path: 'edited.txt',
        source: 'result',
        diffs: [
          {
            path: 'edited.txt',
            oldText: 'repeat\nlead-1\nlead-2\n',
            newText: 'inserted\nrepeat\nlead-1\nlead-2\n',
            oldStart: 1,
            newStart: 1,
          },
          {
            path: 'edited.txt',
            oldText:
              'lead-9\nlead-10\nlead-11\nrepeat\nfive-1\nfive-2\nfive-3\nfive-4\nfive-5\nsecond-old\ngap-1\ngap-2\ngap-3\n',
            newText:
              'lead-9\nlead-10\nlead-11\nchanged\nfive-1\nfive-2\nfive-3\nfive-4\nfive-5\nsecond-new\ngap-1\ngap-2\ngap-3\n',
            oldStart: 10,
            newStart: 11,
          },
          {
            path: 'edited.txt',
            oldText: 'gap-10\ngap-11\ngap-12\ndistant-old\ntail\n',
            newText: 'gap-10\ngap-11\ngap-12\ntail\n',
            oldStart: 29,
            newStart: 30,
          },
        ],
      },
    ])
    expect(await readFile(join(root, 'edited.txt'), 'utf8')).toBe(after)
  })

  it('合并原生 edit 工具调用中的相对路径和执行结果中的绝对路径', async () => {
    const root = await workspace()
    await writeFile(join(root, 'edited.txt'), 'alpha\nbefore\nomega\n')
    const host = await createHost(root)
    ctx = host.ctx
    const { callId, result } = await executeTool(ctx, host.agent, 'edit', {
      file_path: 'edited.txt',
      old_string: 'before',
      new_string: 'after',
    })
    expect(result.isError).toBe(false)
    expect(
      markerFromContent(result.content, { rootCallId: callId, subCallId: callId })?.files,
    ).toEqual([
      {
        path: 'edited.txt',
        source: 'result',
        diffs: [
          {
            path: 'edited.txt',
            oldText: 'alpha\nbefore\nomega\n',
            newText: 'alpha\nafter\nomega\n',
            oldStart: 1,
            newStart: 1,
          },
        ],
      },
    ])
  })

  it('记录单次 apply_patch 中的创建、删除、修改以及移动前后的路径', async () => {
    const root = await workspace()
    await writeFile(join(root, 'edited.txt'), 'old\n')
    await writeFile(join(root, 'deleted.txt'), 'deleted\n', { mode: 0o600 })
    await writeFile(join(root, 'source.txt'), 'before move\n', { mode: 0o640 })
    const host = await createHost(root)
    ctx = host.ctx
    const { callId, result } = await executeTool(ctx, host.agent, 'apply_patch', {
      input: [
        '*** Begin Patch',
        '*** Add File: created.txt',
        '+created',
        '*** Update File: edited.txt',
        '@@',
        '-old',
        '+new',
        '*** Delete File: deleted.txt',
        '*** Update File: source.txt',
        '*** Move to: destination.txt',
        '@@',
        '-before move',
        '+after move',
        '*** End Patch',
      ].join('\n'),
    })
    expect(result.isError).toBe(false)
    const files = markerFromContent(result.content, {
      rootCallId: callId,
      subCallId: callId,
    })?.files
    expect(files).toHaveLength(5)
    expect(files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'created.txt',
          diffs: [
            expect.objectContaining({
              oldText: null,
              newText: 'created\n',
              lifecycle: {
                kind: 'create',
                mode: (await lstat(join(root, 'created.txt'))).mode & 0o777,
              },
            }),
          ],
        }),
        expect.objectContaining({
          path: 'edited.txt',
          diffs: [
            { path: 'edited.txt', oldText: 'old\n', newText: 'new\n', oldStart: 1, newStart: 1 },
          ],
        }),
        expect.objectContaining({
          path: 'deleted.txt',
          diffs: [
            expect.objectContaining({
              oldText: 'deleted\n',
              lifecycle: { kind: 'delete', mode: 0o600 },
            }),
          ],
        }),
        expect.objectContaining({
          path: 'source.txt',
          diffs: [
            expect.objectContaining({
              oldText: 'before move\n',
              lifecycle: { kind: 'delete', mode: 0o640 },
            }),
          ],
        }),
        expect.objectContaining({
          path: 'destination.txt',
          diffs: [
            expect.objectContaining({
              oldText: null,
              newText: 'after move\n',
              lifecycle: {
                kind: 'create',
                mode: (await lstat(join(root, 'destination.txt'))).mode & 0o777,
              },
            }),
          ],
        }),
      ]),
    )
    expect(await readFile(join(root, 'created.txt'), 'utf8')).toBe('created\n')
    expect(await readFile(join(root, 'edited.txt'), 'utf8')).toBe('new\n')
    expect(await readFile(join(root, 'destination.txt'), 'utf8')).toBe('after move\n')
    await expect(access(join(root, 'deleted.txt'))).rejects.toThrow()
    await expect(access(join(root, 'source.txt'))).rejects.toThrow()
  })

  it('默认在 diff hunk 前后保留 3 行上下文', async () => {
    const root = await workspace()
    const before =
      [
        'line-1',
        'line-2',
        'line-3',
        'line-4',
        'line-5',
        'target-old',
        'line-7',
        'line-8',
        'line-9',
        'line-10',
        'line-11',
      ].join('\n') + '\n'
    await writeFile(join(root, 'context.txt'), before)
    const host = await createHost(root)
    ctx = host.ctx
    const { callId, result } = await executeTool(ctx, host.agent, 'edit', {
      file_path: 'context.txt',
      old_string: 'target-old',
      new_string: 'target-new',
    })
    expect(result.isError).toBe(false)
    expect(
      markerFromContent(result.content, { rootCallId: callId, subCallId: callId })?.files,
    ).toEqual([
      {
        path: 'context.txt',
        source: 'result',
        diffs: [
          {
            path: 'context.txt',
            oldText: 'line-3\nline-4\nline-5\ntarget-old\nline-7\nline-8\nline-9\n',
            newText: 'line-3\nline-4\nline-5\ntarget-new\nline-7\nline-8\nline-9\n',
            oldStart: 3,
            newStart: 3,
          },
        ],
      },
    ])
  })
})
