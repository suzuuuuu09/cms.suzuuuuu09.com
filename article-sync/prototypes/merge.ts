type Edit = { from: number; to: number; lines: string[] }

function diffLines(base: string[], next: string[]): Edit[] {
  const n = base.length
  const m = next.length
  const lcs = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      lcs[i][j] = base[i] === next[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])

  const edits: Edit[] = []
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && base[i] === next[j]) {
      i++
      j++
      continue
    }
    const edit: Edit = { from: i, to: i, lines: [] }
    while ((i < n || j < m) && !(i < n && j < m && base[i] === next[j])) {
      if (j >= m || (i < n && lcs[i + 1][j] >= lcs[i][j + 1])) i++
      else edit.lines.push(next[j++])
    }
    edit.to = i
    edits.push(edit)
  }
  return edits
}

export function merge3(base: string, mine: string, theirs: string): string | null {
  if (mine === theirs || theirs === base) return mine
  if (mine === base) return theirs

  const baseLines = base.split('\n')
  const a = diffLines(baseLines, mine.split('\n'))
  const b = diffLines(baseLines, theirs.split('\n'))
  const accepted: Edit[] = [...a]
  for (const edit of b) {
    const touching = a.filter((other) => edit.from <= other.to && other.from <= edit.to)
    if (touching.length === 0) accepted.push(edit)
    else if (touching.length > 1 || JSON.stringify(touching[0]) !== JSON.stringify(edit)) return null
  }

  accepted.sort((x, y) => y.from - x.from)
  for (const edit of accepted) baseLines.splice(edit.from, edit.to - edit.from, ...edit.lines)
  return baseLines.join('\n')
}
