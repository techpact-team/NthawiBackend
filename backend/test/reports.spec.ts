import { csvCell, summary } from '../src/modules/reports/reports.module'

it('quotes CSV fields and neutralises common spreadsheet formula prefixes', () => {
  for (const value of ['=1+1', '+1', '-1', '@SUM(1,2)', '  =1', '\ttext', '\rtext', '\ntext']) {
    expect(csvCell(value)).toBe(`"'${value}"`)
  }
  expect(csvCell('a,"b"')).toBe('"a,""b"""')
  expect(csvCell(null)).toBe('""')
  expect(csvCell(123)).toBe('"123"')
})

it('keeps empty report measures distinct from a measured zero duration', () => {
  expect(summary([])).toMatchObject({expected:0,checkedIn:0,grossDurationSeconds:null,attendancePercent:null,punctualityPercent:null})
  const completedZero = {grossDurationSeconds:0,checkIn:{at:'2026-12-01T06:00:00.000Z'},
    attendanceStatus:'on_time',sessionStatus:'COMPLETED'} as unknown as Parameters<typeof summary>[0][number]
  expect(summary([completedZero]).grossDurationSeconds).toBe(0)
})
