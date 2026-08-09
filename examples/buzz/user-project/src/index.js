export function greeting(name = 'Buzz') {
  return `Hello, ${name}!`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.stdout.write(`${greeting()}\n`);
}
