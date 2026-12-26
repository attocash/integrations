// The thing you sell. Replace these two functions with your own.
import { randomInt } from 'node:crypto';

/** Checks the request before a price is quoted, so nobody pays for input you will refuse. */
export function parseInput({ sides = 6 } = {}) {
  const value = Number(sides);
  if (!Number.isInteger(value) || value < 2 || value > 1000) throw new RangeError('sides must be a whole number from 2 to 1000.');
  return { sides: value };
}

/**
 * Runs once an order is paid. The return value is saved with the order and must fit in JSON.
 * After a crash or an error it can run again for the same order. If it has side effects, use orderId to avoid repeating them.
 */
export async function run({ sides }, { orderId }) {
  return { sides, roll: randomInt(1, sides + 1) };
}
