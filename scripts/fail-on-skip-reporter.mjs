import process from 'node:process';

export default async function* failOnSkip(source) {
  const skipped = [];
  for await (const { type, data } of source) {
    const isResult = type === 'test:pass' || type === 'test:fail';
    if (isResult && data.skip !== undefined) skipped.push(`${data.file}: ${data.name}`);
  }
  if (skipped.length === 0) return;
  process.exitCode = 1;
  yield `${skipped.length} test(s) or suite(s) skipped, and CI allows none:\n`;
  for (const name of skipped) yield `  ${name}\n`;
}
