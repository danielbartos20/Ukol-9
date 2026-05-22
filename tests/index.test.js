import test from 'ava';
import { drizzle } from 'drizzle-orm/libsql';
import { createApp } from '../app.js';
import { todosTable } from '../src/schema.js';

let app;
let db;

test.beforeEach(async function() {
  db = drizzle({ connection: 'file::memory:' });
  await db.run(`
    CREATE TABLE todos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      done BOOLEAN NOT NULL,
      priority TEXT DEFAULT 'normal'
    )
  `);
  app = createApp(db).app;
});

test.serial('Get index', async function (t) {
  const rsp = await app.request(new Request('http://localhost/'));
  t.is(rsp.status, 200);
});

test.serial('Create todo', async function (t) {
  const res = await app.request(new Request('http://localhost/add-todo', {
    method: 'POST',
    body: new URLSearchParams({ title: 'Testovací todo' }),
  }));
  t.is(res.status, 302);
  t.is(res.headers.get('location'), '/');
  const todos = await db.select().from(todosTable).all();
  t.is(todos.length, 1);
  t.is(todos[0].title, 'Testovací todo');
});

test.serial('Get todo detail', async function (t) {
  await db.insert(todosTable).values({ title: 'Detail test', done: false, priority: 'normal' });
  const todos = await db.select().from(todosTable).all();
  const id = todos[0].id;
  const res = await app.request(new Request(`http://localhost/todo/${id}`));
  t.is(res.status, 200);
  const body = await res.text();
  t.true(body.includes('Detail test'));
});

test.serial('Delete todo', async function (t) {
  await db.insert(todosTable).values({ title: 'Todo k odstranění', done: false, priority: 'normal' });
  const todos = await db.select().from(todosTable).all();
  const id = todos[0].id;
  const rsp = await app.request(new Request(`http://localhost/delete-todo/${id}`, { method: 'POST' }));
  t.is(rsp.status, 302);
  t.is(rsp.headers.get('location'), '/');
  const remainingTodos = await db.select().from(todosTable).all();
  const deletedTodo = remainingTodos.find(todo => todo.id === id);
  t.is(deletedTodo, undefined);
});
