import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { scanZstdFrames } from '../../packages/session/session-persistence-jsonl/src/zstd.ts'

const sessionId = process.argv[2]
const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
const p = join(dshHome, 'sessions', '--D-tmp-bench-indexer--', sessionId, 'session.v4.jsonl.zstd')
const buf = readFileSync(p)
const events: Array<Record<string, unknown>> = []
for (const f of scanZstdFrames(buf).frames) {
  const chunk = zstdDecompressSync(buf.subarray(f.start, f.end)).toString('utf8')
  for (const line of chunk.split(/\r?\n/)) {
    if (line.trim()) events.push(JSON.parse(line) as Record<string, unknown>)
  }
}

console.log('Total events:', events.length)
const counts: Record<string, number> = {}
for (const e of events) counts[String(e.type)] = (counts[String(e.type)] ?? 0) + 1
console.log('Event type counts:', counts)

for (const e of events) {
  const t = String(e.type)
  const d = (e.data ?? {}) as Record<string, unknown>
  if (t === 'system/message') {
    const msg = (d.message ?? {}) as Record<string, unknown>
    const txt = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
    const idx = txt.indexOf('Multi-Resolution')
    const mapIdx = txt.indexOf('<canvas-map')
    const mapIdx2 = txt.indexOf('code-canvas')
    const mapIdx3 = txt.indexOf('blk:')
    console.log('SYSTEM seq=', e.seq, 'len=', txt.length, 'idx(Multi-Res)=', idx, 'idx(<canvas-map)=', mapIdx, 'idx(code-canvas)=', mapIdx2, 'idx(blk:)=', mapIdx3)
    if (mapIdx3 >= 0) console.log('--- MAP EXCERPT ---\n' + txt.slice(Math.max(0, mapIdx3 - 120), mapIdx3 + 300))
  } else if (t === 'canvas/snapshot') {
    const st = (d.state ?? {}) as Record<string, unknown>
    console.log('CANVAS_SNAP seq=', e.seq, 'action=', d.action, 'usedTokens=', st.usedTokens, 'entries=', Object.keys((st.entries ?? {}) as object))
  } else if (t === 'tool/call') {
    console.log('TOOL_CALL seq=', e.seq, d.toolName, JSON.stringify(d.args ?? d.input ?? '').slice(0, 140))
  } else if (t === 'tool/result') {
    const msg = (d.message ?? {}) as Record<string, unknown>
    const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '')
    const isErr = Boolean(msg.isError ?? d.isError)
    const tag = content.includes('Canvas') || content.includes('canvas') || isErr || typeof e.surfaceOp === 'object'
    if (tag) {
      console.log('TOOL_RES seq=', e.seq, 'op=', JSON.stringify(e.surfaceOp), 'isErr=', isErr, 'len=', content.length, 'preview=', content.slice(0, 180).replace(/\r?\n/g, ' '))
    }
  } else if (t === 'compaction/prune') {
    console.log('PRUNE seq=', e.seq, JSON.stringify(d))
  }
}
