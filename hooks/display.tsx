import type { EngineInterface, Register } from 'claude-code'

// Where the token line is shown. Only 'log' is the original behaviour; delete this file and its
// three uses in watch.ts to remove band and toast entirely.
export const MODES = ['log', 'band', 'toast'] as const
export type Mode = (typeof MODES)[number]

const TOAST_MS = 15_000

// shortcut: the band text lives in a module variable, so a hot reload clears it; fine for a one-shot notice.
let bandRows: string[] = []

export function registerBand(on: Parameters<Register>[0]) {
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (bandRows.length === 0 || e.props.hasSurvey) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {bandRows.map((row) => (
          <Text dimColor>{row}</Text>
        ))}
        <Button
          key="hide"
          label="Hide"
          onPress={() => {
            bandRows = []
            $.ui.invalidate('ui.render')
          }}
        />
      </Box>
    )
  })
}

export async function announce($: EngineInterface, mode: Mode, line: string) {
  if (mode === 'band') {
    // ui.log rows get a "setup-watch:" prefix and cannot hold a line break; the band has neither limit.
    bandRows = line.split('\n')
    $.ui.invalidate('ui.render')
    return
  }
  if (mode === 'toast') {
    $.ui.toast(line.replace('\n', ' '), { timeoutMs: TOAST_MS })
    return
  }
  // ui.log draws one row per call and renders a "\n" inside as a garbled glyph, so each line is its own call.
  for (const row of line.split('\n')) $.ui.log(row)
}
