/**
 * Otázky v termináli (heslá sa pri písaní nezobrazujú).
 */

'use strict';

const readline = require('node:readline/promises');

async function promptVisible(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

function promptHidden(question) {
  return new Promise((resolve) => {
    process.stdout.write(question);
    const stdin = process.stdin;

    if (!stdin.isTTY) {
      // Non-interactive fallback (napr. spustené cez pipe) — viditeľné
      let buf = '';
      stdin.resume();
      stdin.setEncoding('utf8');
      const onData = (chunk) => {
        buf += chunk;
        if (buf.includes('\n')) {
          stdin.removeListener('data', onData);
          stdin.pause();
          resolve(buf.split('\n')[0].trim());
        }
      };
      stdin.on('data', onData);
      return;
    }

    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    let value = '';
    const onData = (char) => {
      // Ctrl+C
      if (char === '\u0003') {
        process.stdout.write('\n');
        process.exit(1);
      }
      // Enter / EOT
      if (char === '\r' || char === '\n' || char === '\u0004') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stdout.write('\n');
        return resolve(value);
      }
      // Backspace
      if (char === '\u007f' || char === '\b') {
        if (value.length > 0) {
          value = value.slice(0, -1);
          process.stdout.write('\b \b');
        }
        return;
      }
      value += char;
      process.stdout.write('*');
    };
    stdin.on('data', onData);
  });
}

module.exports = { promptVisible, promptHidden };
