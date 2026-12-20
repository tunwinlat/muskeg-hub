"""Start separate pproxy listeners for IPv4 SOCKS4 and hostname-based SOCKS5."""

import asyncio
import json
import sys

import pproxy


async def main():
    target_port = int(sys.argv[1])
    # Keep all forwarding on loopback while permitting the client to delegate name resolution.
    upstream = pproxy.Connection(f"tunnel://127.0.0.1:{target_port}")
    v4 = await pproxy.Connection("socks4://127.0.0.1:0").start_server(
        dict(rserver=[upstream], block=lambda host: host != "192.0.2.1"))
    v5 = await pproxy.Connection("socks5://127.0.0.1:0").start_server(
        dict(rserver=[upstream], block=lambda host: host != "server.test"))
    async with v4, v5:
        print(json.dumps([v4.sockets[0].getsockname()[1], v5.sockets[0].getsockname()[1]]),
              flush=True)
        # Exit even if the Electron parent dies.
        await asyncio.to_thread(sys.stdin.buffer.read)


asyncio.run(main())
