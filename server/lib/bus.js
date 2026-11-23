// Server-Sent Events broadcaster. One instance per server.
export class Bus {
  constructor() {
    this.clients = new Set();
    this.heartbeat = setInterval(() => { for (const c of this.clients) c.write(': hb\n\n'); }, 15000);
    this.heartbeat.unref();
  }

  attach(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 1000\n\n');
    this.clients.add(res);
    req.on('close', () => this.clients.delete(res));
  }

  emit(event, data) {
    if (!this.clients.size) return;
    const s = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of this.clients) c.write(s);
  }

  close() {
    clearInterval(this.heartbeat);
    for (const c of this.clients) c.end();
    this.clients.clear();
  }
}
