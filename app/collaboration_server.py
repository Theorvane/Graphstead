"""Experimental bounded server launcher, not enabled by the default image command.

Synthetic acceptance invokes this entry point. No existing installation is
enabled or migrated by installing the source. One bounded ASGI worker initially.
"""


def main():
    import uvicorn
    from . import collaboration_transport
    from .main import app
    collaboration_transport.LIMITED_SERVER = True
    uvicorn.run(app, host='0.0.0.0', port=8000, access_log=False,
                ws='websockets', ws_max_size=524288, ws_max_queue=1,
                ws_per_message_deflate=False, ws_ping_interval=20, ws_ping_timeout=20)


if __name__ == '__main__':
    main()
