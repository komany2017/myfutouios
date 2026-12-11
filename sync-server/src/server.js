import { createApp } from './app.js';

const port = Number(process.env.PORT) || 8787;
const host = process.env.HOST || '0.0.0.0';
const dataDir = process.env.DATA_DIR || './data';

const app = await createApp({ dataDir });

const server = app.listen(port, host, () => {
    console.log(`[${new Date().toISOString()}] 腹透康同步服务已启动: http://${host}:${port}`);
    console.log(`[${new Date().toISOString()}] 数据目录: ${dataDir}`);
});

function shutdown(signal) {
    console.log(`\n[${new Date().toISOString()}] 收到 ${signal}，正在关闭…`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
