import { csvCell } from '../src/modules/reports/reports.module'

it('quotes CSV fields and neutralises common spreadsheet formula prefixes', () => {
  for (const value of ['=1+1', '+1', '-1', '@SUM(1,2)', '  =1', '\ttext', '\rtext', '\ntext']) {
    expect(csvCell(value)).toBe(`"'${value}"`)
  }
  expect(csvCell('a,"b"')).toBe('"a,""b"""')
  expect(csvCell(null)).toBe('""')
  expect(csvCell(123)).toBe('"123"')
})
