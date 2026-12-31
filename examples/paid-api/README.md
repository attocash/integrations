# Paid API route and MCP tool

A small server that sells one product, a dice roll, for a small ATTO payment. It offers the
same product as an HTTP route and as an MCP tool. Buyers can pay with any Atto wallet that can
send an exact amount, such as the [Atto CLI](../../atto-cli/README.md) or
[wallet MCP](../../atto-mcp/README.md).

The server needs an address to be paid at. It never holds a private key.

## Run it

Requires Node.js 24.15.0 or newer. From this directory:

```sh
npm install
ATTO_DESTINATION=atto://YOUR_ADDRESS npm start
```

In PowerShell, run `$env:ATTO_DESTINATION = 'atto://YOUR_ADDRESS'` and then `npm start`.

## Buy a result

```sh
curl "http://127.0.0.1:8787/roll?sides=20"
```

The server answers `402` with an order. Run the `atto send` command under `pay.cli`. It sends real
ATTO. Then repeat the request with the order ID and the transaction hash:

```sh
curl -H "Atto-Order: ORDER_ID" -H "Atto-Payment: HASH" http://127.0.0.1:8787/roll
```

The answer has the result and a receipt. Repeating this request returns the same answer.

For the MCP tool, connect a client to `http://127.0.0.1:8787/mcp`.

## Files

| File | What it does |
| --- | --- |
| `product.mjs` | The product. Replace it with yours. |
| `orders.mjs` | Quotes, payment checks and saved results |
| `server.mjs` | The HTTP route, and the server that also hosts `/mcp` |
| `mcp.mjs` | The MCP tool |

## Settings

| Variable | Default |
| --- | --- |
| `ATTO_DESTINATION` | Required |
| `ATTO_PRICE` | `0.001` ATTO. Each order adds up to 0.000009999 ATTO so that its amount is unique. |
| `ATTO_NETWORK` | `LIVE` |
| `ATTO_NODE_URL` | `https://gatekeeper.live.application.atto.cash` |
| `DATABASE` | `orders.sqlite` |
| `PORT` | `8787` |

The [guide](https://atto.cash/docs/integration/paid-api) explains how a payment is matched to its
order, what each response means and what to change before you put a server online.

## Test it

`npm test` needs no wallet, funds or network access. In this repository, `npm test` at the root
also has the CLI's wallet engine pay an order through a stand-in local node.
