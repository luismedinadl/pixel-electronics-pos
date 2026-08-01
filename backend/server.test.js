const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-pos-'));
process.env.DATA_DIR = testDir;
const { createServer, verifyPassword, passwordHash } = require('./server');
let server; let base; let adminToken;

async function request(route, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  const response = await fetch(`${base}${route}`, { method: options.method || 'GET', headers, body: options.body ? JSON.stringify(options.body) : undefined });
  const data = await response.json(); return { status: response.status, data };
}

test.before(async () => { server = createServer(); await new Promise(resolve => server.listen(0, resolve)); base = `http://127.0.0.1:${server.address().port}`; const login = await request('/api/auth/login',{method:'POST',body:{username:'admin',password:'Admin123!'}}); adminToken=login.data.token; });
test.after(async () => { await new Promise(resolve => server.close(resolve)); fs.rmSync(testDir,{recursive:true,force:true}); });

test('CP01/CP02: inicio de sesión válido e inválido', async () => { assert.ok(adminToken); const invalid=await request('/api/auth/login',{method:'POST',body:{username:'admin',password:'incorrecta'}}); assert.equal(invalid.status,401); });
test('las contraseñas se verifican mediante hash', () => { const stored=passwordHash('secreto123'); assert.notEqual(stored,'secreto123'); assert.equal(verifyPassword('secreto123',stored),true); assert.equal(verifyPassword('otro',stored),false); });
test('CP03/CP04: usuarios y permisos por rol', async () => { const created=await request('/api/users',{method:'POST',token:adminToken,body:{name:'Caja 2',username:'caja2',password:'Caja2026!',role:'Cajero'}}); assert.equal(created.status,201); const login=await request('/api/auth/login',{method:'POST',body:{username:'caja2',password:'Caja2026!'}}); const denied=await request('/api/users',{token:login.data.token}); assert.equal(denied.status,403); });
test('CP05-CP08: producto, edición y movimiento de inventario', async () => { const created=await request('/api/products',{method:'POST',token:adminToken,body:{sku:'TST-1',name:'Producto prueba',brand:'Pixel',category:'Pruebas',price:100,cost:50,stock:5,minStock:2}}); assert.equal(created.status,201); const edited=await request(`/api/products/${created.data.id}`,{method:'PUT',token:adminToken,body:{...created.data,price:120}}); assert.equal(edited.data.price,120); const movement=await request('/api/inventory/movements',{method:'POST',token:adminToken,body:{productId:created.data.id,type:'SALIDA',quantity:2,reason:'Prueba'}}); assert.equal(movement.data.newStock,3); });
test('CP09-CP14: cliente, venta, stock, ticket y reportes', async () => { const customer=await request('/api/customers',{method:'POST',token:adminToken,body:{name:'Ana Prueba',phone:'3312345678',email:'ana@example.com'}}); const products=await request('/api/products',{token:adminToken}); const product=products.data.find(p=>p.sku==='TST-1'); const sale=await request('/api/sales',{method:'POST',token:adminToken,body:{customerId:customer.data.id,paymentMethod:'Tarjeta',items:[{productId:product.id,quantity:1}]}}); assert.equal(sale.status,201); assert.match(sale.data.folio,/^PE-/); assert.equal(sale.data.total,120); const after=await request('/api/products',{token:adminToken}); assert.equal(after.data.find(p=>p.id===product.id).stock,2); const report=await request('/api/reports/sales',{token:adminToken}); assert.equal(report.data.summary.count,1); const inventory=await request('/api/reports/inventory',{token:adminToken}); assert.ok(inventory.data.stockUnits>0); });
