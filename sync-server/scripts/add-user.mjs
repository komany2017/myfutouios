import { Store } from '../src/store.js';
import { hashPassword } from '../src/auth.js';

const [username, password] = process.argv.slice(2);

if (!username || !password) {
    console.error('用法：node scripts/add-user.mjs <用户名> <密码>');
    console.error('示例：node scripts/add-user.mjs komany "一个足够长的密码"');
    process.exit(1);
}
if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) {
    console.error('用户名需为 3-32 位字母、数字、下划线、点或横线');
    process.exit(1);
}
if (password.length < 8) {
    console.error('密码至少 8 位');
    process.exit(1);
}

const store = new Store(process.env.DATA_DIR || './data');
await store.init();

try {
    const user = await store.createUser({
        username,
        passwordHash: await hashPassword(password),
        allowRegister: true
    });
    console.log(`已创建账号：${user.username}（${user.id}）`);
} catch (error) {
    console.error(`创建失败：${error.message}`);
    process.exit(1);
}
