/** Offline provider response used to test that Private diagnostics do not copy provider bodies. */
globalThis.fetch = Object.assign(async () => new Response(JSON.stringify({ error: { message: 'PRIVATE_CANARY_PROVIDER_BODY' } }), {
  status: 400, headers: { 'content-type': 'application/json' },
}), { preconnect() {} }) as typeof globalThis.fetch
