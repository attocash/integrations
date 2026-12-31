import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { paymentRequired, PaymentError } from './orders.mjs';
import { parseInput } from './product.mjs';

/** Serves the product as an MCP tool over HTTP. It uses the same orders as the plain route. */
export function paidMcpHandler(orders) {
  return createMcpHandler(() => {
    const server = new McpServer({ name: 'paid-dice', version: '1.0.0' });
    server.registerTool('roll_dice', {
      description: 'Rolls one die for a small ATTO payment. Call it without orderId to open an order. Pay the exact amount, '
        + 'then call it again with orderId and paymentHash. If a call fails, repeat it with the same values. Never pay twice for one order.',
      inputSchema: z.object({
        sides: z.number().int().min(2).max(1000).default(6).describe('Used when the order is opened.'),
        orderId: z.string().optional().describe('order.id from the first call.'),
        paymentHash: z.string().optional().describe('Transaction hash of the confirmed payment.'),
      }),
    }, async ({ sides, orderId, paymentHash }) => {
      const reply = (value, isError = false) => {
        const structuredContent = JSON.parse(JSON.stringify(value));
        return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent, isError };
      };
      try {
        if (orderId || paymentHash) return reply(await orders.redeem(orderId, paymentHash));
        return reply(paymentRequired(orders.quote(parseInput({ sides }))));
      } catch (error) {
        if (error instanceof PaymentError) return reply(error, true);
        console.error(error);
        return reply({ error: 'internal_error' }, true);
      }
    });
    return server;
  });
}
