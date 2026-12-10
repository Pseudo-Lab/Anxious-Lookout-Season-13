"""API process entry: one app on the public listener 8080 (Traefik only, by policy).

The app serves no /api/internal route since #124 (the runner tool callback and its 8081 listener are
gone). The gate still answers 404 for the whole /api/internal prefix before the app sees it, as a
second layer behind Traefik's exclusion: uvicorn decodes %2F, %5C and %00 into the path that the app
routes on, while Traefik matches them undecoded (#62 review). The prefix has no trailing slash.

The listener keeps uvicorn's --no-proxy-headers behaviour. Plain `uvicorn app.main:create_app`
(compose stacks, tests) is unchanged: the gate applies only to this entry.
"""
import json
import socket

PUBLIC_PORT = 8080
NOT_FOUND = json.dumps({'error': {'code': 'not_found', 'message': 'Not found'}}).encode()


def allowed(path, base_path):
    """Whether a request may reach the app: never under the /api/internal prefix."""
    return not path.startswith(base_path + '/api/internal')


def gate(app, base_path):
    async def gated(scope, receive, send):
        kind = scope['type']
        if kind in {'http', 'websocket'} and not allowed(scope['path'], base_path):
            if kind == 'websocket':
                await send({'type': 'websocket.close', 'code': 1008})
                return
            await send({'type': 'http.response.start', 'status': 404, 'headers': [
                (b'content-type', b'application/json'), (b'cache-control', b'no-store'),
                (b'content-length', str(len(NOT_FOUND)).encode())]})
            await send({'type': 'http.response.body', 'body': NOT_FOUND})
            return
        await app(scope, receive, send)
    return gated


def listener(port):
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(('0.0.0.0', port))
    sock.listen(2048)
    sock.set_inheritable(True)
    return sock


def main():
    import uvicorn
    from .main import create_app
    from .settings import Settings
    settings = Settings.load()
    app = gate(create_app(settings), settings.base_path)
    config = uvicorn.Config(app, workers=1, access_log=False, proxy_headers=False, http='h11')
    uvicorn.Server(config).run(sockets=[listener(PUBLIC_PORT)])


if __name__ == '__main__':
    main()
