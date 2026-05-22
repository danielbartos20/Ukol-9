import { Hono } from 'hono';
import { createNodeWebSocket } from '@hono/node-ws';
import ejs from 'ejs';
import { eq, or, isNull } from 'drizzle-orm';
import { todosTable, usersTable } from './src/schema.js';
import crypto from 'crypto';

function generateSalt() {
    return crypto.randomBytes(16).toString('hex');
};

function hashPassword(password, salt) {
    return crypto.pbkdf2Sync(password, salt, 1000, 64, 'sha512').toString('hex');
};

function generateToken() {
    return crypto.randomBytes(32).toString('hex');
};

function verifyPassword(password, salt, hash) {
    const passwordHash = hashPassword(password, salt);
    return passwordHash === hash;
};

function getCookie(c, name) {
    const cookieHeader = c.req.header('cookie') || '';
    const cookies = {};
    cookieHeader.split(';').forEach(cookie => {
        const [key, value] = cookie.trim().split('=');
        if (key) cookies[key] = decodeURIComponent(value || '');
    });
    return cookies[name] || null;
};

async function requireAuth(db, token) {
    if (!token) return null;
    const user = await db.select().from(usersTable).where(eq(usersTable.token, token)).get();
    return user || null;
};

export function createApp(db) {
    const app = new Hono();
    const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });

    /** 
     * @type {Set<WSContext<WebSocket>>} 
     */
    let webSockets = new Set();
    
    const webSocketUsers = new Map();

    async function sendTodosToAllWS() {
        try {
            const todos = await db.select().from(todosTable).all();
            for (const webSocket of webSockets) {
                const userId = webSocketUsers.get(webSocket);
                const publicTodos = todos.filter(t => t.user_id === null);
                const userTodos = userId ? todos.filter(t => t.user_id === userId) : [];
                const visibleTodos = userId ? publicTodos.concat(userTodos): publicTodos;
                
                const html = await ejs.renderFile('views/_todos.html', {
                    todos: visibleTodos,
                    publicTodos,
                    userTodos,
                    user: userId ? { id: userId } : null
                });
                webSocket.send(JSON.stringify({
                    type: 'todos',
                    html
                }));
            };
        } catch (e) {
            console.error(e);
        };
    };

    async function sendTodoDetailToAllWS(todoId) {
        try {
            const todo = await db.select().from(todosTable).where(eq(todosTable.id, todoId)).get();
            if (todo) {
                for (const webSocket of webSockets) {
                    const userId = webSocketUsers.get(webSocket);
                    const hasAccess = userId 
                        ? (todo.user_id === null || todo.user_id === userId)
                        : (todo.user_id === null);
                    if (hasAccess) {
                        const html = await ejs.renderFile('views/_detail.html', { todo });
                        webSocket.send(JSON.stringify({
                            type: 'todo_detail',
                            todoId: todo.id,
                            html: html
                        }));
                    };
                };
            };
        } catch (e) {
            console.error(e);
        };
    };

    function sendTodoDeletedToAllWS(todoId) {
        for (const webSocket of webSockets) {
            webSocket.send(JSON.stringify({
                type: 'todo_deleted',
                todoId: todoId
            }));
        };
    };

    app.get('/', async function (c) {
        const token = getCookie(c, 'auth_token');
        const user = await requireAuth(db, token);
        const allTodos = await db.select().from(todosTable).all();
        const publicTodos = allTodos.filter(t => t.user_id === null);
        const userTodos = user ? allTodos.filter(t => t.user_id === user.id) : [];
        const todos = user ? publicTodos.concat(userTodos) : publicTodos;
        const html = await ejs.renderFile('./views/index.html', { todos, publicTodos, userTodos, user });
        return c.html(html);
    });

    app.get('/register', async function (c) {
        const html = await ejs.renderFile('./views/register.html', {});
        return c.html(html);
    });

    app.post('/register', async function (c) {
        try {
            const body = await c.req.formData();
            const email = body.get('email');
            const password = body.get('password');
            const passwordConfirm = body.get('passwordConfirm');
            if (!email || !password || !passwordConfirm) {
                return c.text('Všechna pole musí být vyplněna', 400);
            };
            if (password !== passwordConfirm) {
                return c.text('Hesla se neshodují', 400);
            };
            const existingUser = await db.select().from(usersTable).where(eq(usersTable.email, email)).get();
            if (existingUser) {
                return c.text('Uživatel s tímto e-mailem už existuje', 400);
            };
            const salt = generateSalt();
            const passwordHash = hashPassword(password, salt);
            const token = generateToken();
            await db.insert(usersTable).values({
                email,
                password_hash: passwordHash,
                salt,
                token
            });
            c.header('Set-Cookie', `auth_token=${token}; Path=/; Max-Age=${60 * 60 * 24 * 7}`);
            return c.redirect('/');
        } catch (e) {
            console.error(e);
            return c.text('Při registraci došlo k chybě', 500);
        };
    });

    app.get('/login', async function (c) {
        const html = await ejs.renderFile('./views/login.html', {});
        return c.html(html);
    });

    app.post('/login', async function (c) {
        try {
            const body = await c.req.formData();
            const email = body.get('email');
            const password = body.get('password');
            if (!email || !password) {
                return c.text('Email a heslo jsou povinné', 400);
            };
            const user = await db.select().from(usersTable).where(eq(usersTable.email, email)).get();
            if (!user || !verifyPassword(password, user.salt, user.password_hash)) {
                return c.text('Kombinace e-mailu a hesla je nesprávná', 401);
            };
            const token = generateToken();
            await db.update(usersTable).set({ token }).where(eq(usersTable.id, user.id));

            c.header('Set-Cookie', `auth_token=${token}; Path=/; Max-Age=${60 * 60 * 24 * 7}`);
            return c.redirect('/');
        } catch (e) {
            console.error(e);
            return c.text('Chyba při přihlášení', 500);
        };
    });

    app.get('/logout', async function (c) {
        c.header('Set-Cookie', `auth_token=; Path=/; Max-Age=0`);
        return c.redirect('/');
    });

    app.get('/ws', upgradeWebSocket(function (c) {
        return {
            onOpen(event, ws) {
                console.log('Spojení navázáno.');
                const token = getCookie(c, 'auth_token');
                requireAuth(db, token).then(user => {
                    webSocketUsers.set(ws, user?.id || null);
                });
                webSockets.add(ws);
            },
            onMessage(event, ws) {
                console.log('Zpráva:', event.data);
            },
            onClose(event, ws) {
                console.log('Spojení ukončeno.');
                webSockets.delete(ws);
                webSocketUsers.delete(ws);
            }
        };
    }));

    app.get('/todo/:id', async function (c) {
        const token = getCookie(c, 'auth_token');
        const user = await requireAuth(db, token);
        const todoId = Number(c.req.param('id'));
        const todo = await db.select().from(todosTable).where(eq(todosTable.id, todoId)).get();
        if (!todo) {
            return c.notFound();
        };
        if (todo.user_id !== null) {
            if (!user) {
                return c.redirect('/login');
            };
            if (todo.user_id !== user.id) {
                return c.notFound();
            };
        };
        const html = await ejs.renderFile('./views/detail.html', { todo });
        return c.html(html);
    });

    app.post('/add-todo', async function (c) {
        const token = getCookie(c, 'auth_token');
        const user = await requireAuth(db, token);
        const body = await c.req.formData();
        await db.insert(todosTable).values({
            title: body.get('title'),
            done: false,
            user_id: user ? user.id : null
        });
        sendTodosToAllWS();
        return c.redirect('/');
    });

    app.post('/done-todo/:id', async function (c) {
        const token = getCookie(c, 'auth_token');
        const user = await requireAuth(db, token);
        const todoId = Number(c.req.param('id'));
        const todo = await db.select().from(todosTable).where(eq(todosTable.id, todoId)).get();
        if (!todo) {
            return c.notFound();
        };
        if (todo.user_id !== null) {
            if (!user) return c.redirect('/login');
            if (todo.user_id !== user.id) return c.notFound();
        };
        await db.update(todosTable).set({ done: !todo.done }).where(eq(todosTable.id, todoId));
        sendTodosToAllWS();
        sendTodoDetailToAllWS(todoId);
        return c.redirect('/');
    });

    app.post('/update-todo/:id', async function (c) {
        const token = getCookie(c, 'auth_token');
        const user = await requireAuth(db, token);
        const todoId = Number(c.req.param('id'));
        const body = await c.req.parseBody();
        const todo = await db.select().from(todosTable).where(eq(todosTable.id, todoId)).get();
        if (!todo) {
            return c.notFound();
        };
        if (todo.user_id !== null) {
            if (!user) return c.redirect('/login');
            if (todo.user_id !== user.id) return c.notFound();
        };
        if (todo.title !== body.title) {
            await db.update(todosTable).set({ title: body.title }).where(eq(todosTable.id, todoId));
        };
        if (todo.priority !== body.priority) {
            await db.update(todosTable).set({ priority: body.priority }).where(eq(todosTable.id, todoId));
        };
        sendTodosToAllWS();
        sendTodoDetailToAllWS(todoId);
        return c.redirect(c.req.header("Referer"));
    });

    app.post('/delete-todo/:id', async function (c) {
        const token = getCookie(c, 'auth_token');
        const user = await requireAuth(db, token);
        const todoId = Number(c.req.param('id'));
        const todo = await db.select().from(todosTable).where(eq(todosTable.id, todoId)).get();
        if (!todo) {
            return c.notFound();
        };
        if (todo.user_id !== null) {
            if (!user) return c.redirect('/login');
            if (todo.user_id !== user.id) return c.notFound();
        };
        await db.delete(todosTable).where(eq(todosTable.id, todoId));
        sendTodosToAllWS();
        sendTodoDeletedToAllWS(todoId);
        return c.redirect('/');
    });

    return { app, injectWebSocket };
};