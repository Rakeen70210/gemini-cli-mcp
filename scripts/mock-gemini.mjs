#!/usr/bin/env node

const prompt = process.argv.slice(2).join(" ");

if (/Say 'pong' and nothing else\./.test(prompt)) {
  process.stdout.write("pong\n");
} else if (/Always reply with exactly the single word 'pong'\./.test(prompt)) {
  process.stdout.write("pong\n");
} else if (/Summarize/.test(prompt)) {
  process.stdout.write("summary\n");
} else if (/objective summary/i.test(prompt)) {
  process.stdout.write("objective summary\n");
} else if (/structured debate/i.test(prompt)) {
  process.stdout.write("explicit workflows are more reliable for LLM-driven debates.\n");
} else {
  process.stdout.write("pong\n");
}
