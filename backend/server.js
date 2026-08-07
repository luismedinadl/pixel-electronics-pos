const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'database.json');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const sessions = new Map();
let postgresPool;
let apiQueue = Promise.resolve();

const ROLE_PERMISSIONS = {
  Administrador: ['dashboard', 'products:read', 'products:write', 'inventory:write', 'customers:read', 'customers:write', 'sales:write', 'reports:read', 'users:write', 'backup:write'],
  Cajero: ['dashboard', 'products:read', 'customers:read', 'customers:write', 'sales:write'],
  Empleado: ['dashboard', 'products:read', 'inventory:write']
};

function passwordHash(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, expected] = String(stored).split(':');
  if (!salt || !expected) return false;
  const actual = crypto.scryptSync(password, salt, 64);
  const expectedBuffer = Buffer.from(expected, 'hex');
  return actual.length === expectedBuffer.length && crypto.timingSafeEqual(actual, expectedBuffer);
}

function seedDatabase() {
  const now = new Date().toISOString();
  return {
    meta: { version: 1, createdAt: now, updatedAt: now, nextId: 100 },
    settings: { businessName: 'Pixel Electronics', currency: 'MXN', taxRate: 0.16, lowStockThreshold: 5 },
    users: [
      { id: 1, name: 'Administrador', username: 'admin', passwordHash: passwordHash('Admin123!'), role: 'Administrador', active: true, createdAt: now },
      { id: 2, name: 'Caja Principal', username: 'cajero', passwordHash: passwordHash('Caja123!'), role: 'Cajero', active: true, createdAt: now },
      { id: 3, name: 'Encargado de inventario', username: 'empleado', passwordHash: passwordHash('Stock123!'), role: 'Empleado', active: true, createdAt: now }
    ],
    products: [
      { id: 10, sku: 'LAP-001', name: 'Laptop Pro 14', brand: 'Pixel', category: 'Cómputo', price: 12999, cost: 9400, stock: 8, minStock: 3, active: true, createdAt: now },
      { id: 11, sku: 'TEL-001', name: 'Smartphone X', brand: 'Pixel', category: 'Telefonía', price: 6999, cost: 4800, stock: 12, minStock: 5, active: true, createdAt: now },
      { id: 12, sku: 'AUD-001', name: 'Auriculares Noise', brand: 'Sonic', category: 'Audio', price: 1299, cost: 700, stock: 4, minStock: 5, active: true, createdAt: now },
      { id: 13, sku: 'ACC-001', name: 'Mouse Gamer', brand: 'Volt', category: 'Accesorios', price: 799, cost: 380, stock: 15, minStock: 4, active: true, createdAt: now }
    ],
    customers: [{ id: 20, name: 'Público general', phone: '0000000000', email: '', rfc: 'XAXX010101000', active: true, createdAt: now }],
    sales: [],
    inventoryMovements: [],
    auditLog: []
  };
}

function usesPostgres() { return Boolean(process.env.DATABASE_URL); }

function getPostgresPool() {
  if (!postgresPool) {
    const { Pool } = require('pg');
    postgresPool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5, connectionTimeoutMillis: 10000 });
    postgresPool.on('error', (error) => console.error('Conexión PostgreSQL interrumpida:', error.message));
  }
  return postgresPool;
}

async function ensureDatabase() {
  if (usesPostgres()) {
    const pool = getPostgresPool();
    await pool.query(`CREATE TABLE IF NOT EXISTS pos_state (
      id SMALLINT PRIMARY KEY CHECK (id = 1),
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS pos_backups (
      id BIGSERIAL PRIMARY KEY,
      filename TEXT NOT NULL UNIQUE,
      data JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await pool.query('INSERT INTO pos_state (id, data) VALUES (1, $1::jsonb) ON CONFLICT (id) DO NOTHING', [JSON.stringify(seedDatabase())]);
    return;
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  if (!fs.existsSync(DB_FILE)) await writeDatabase(seedDatabase());
}

async function readDatabase() {
  await ensureDatabase();
  if (usesPostgres()) {
    const result = await getPostgresPool().query('SELECT data FROM pos_state WHERE id = 1');
    if (!result.rows.length) throw new Error('No se encontró el estado inicial de PostgreSQL');
    return result.rows[0].data;
  }
  return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}

async function writeDatabase(db) {
  db.meta.updatedAt = new Date().toISOString();
  if (usesPostgres()) {
    await getPostgresPool().query('UPDATE pos_state SET data = $1::jsonb, updated_at = NOW() WHERE id = 1', [JSON.stringify(db)]);
    return;
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temp = `${DB_FILE}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(db, null, 2));
  fs.renameSync(temp, DB_FILE);
}

function nextId(db) { db.meta.nextId += 1; return db.meta.nextId; }
function publicUser(user) { const { passwordHash: _, ...safe } = user; return { ...safe, permissions: ROLE_PERMISSIONS[user.role] || [] }; }
function audit(db, user, action, entity, entityId, details = '') { db.auditLog.push({ id: nextId(db), date: new Date().toISOString(), user: user.username, action, entity, entityId, details }); }
function hasPermission(user, permission) { return (ROLE_PERMISSIONS[user.role] || []).includes(permission); }
function clean(value, max = 120) { return String(value ?? '').trim().slice(0, max); }
function number(value, field, minimum = 0) { const parsed = Number(value); if (!Number.isFinite(parsed) || parsed < minimum) throw httpError(400, `${field} no es válido`); return parsed; }
function httpError(status, message) { const error = new Error(message); error.status = status; return error; }

function json(res, status, data, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(data));
}

async function body(req) {
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 1_000_000) throw httpError(413, 'Solicitud demasiado grande'); }
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw httpError(400, 'JSON no válido'); }
}

async function auth(req, permission) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const session = sessions.get(token);
  if (!session || session.expiresAt < Date.now()) { sessions.delete(token); throw httpError(401, 'Sesión inválida o vencida'); }
  const db = await readDatabase();
  const user = db.users.find((item) => item.id === session.userId && item.active);
  if (!user) throw httpError(401, 'Usuario no disponible');
  if (permission && !hasPermission(user, permission)) throw httpError(403, 'No tienes permiso para esta operación');
  return { db, user, token };
}

function routeMatch(pathname, pattern) {
  const names = [];
  const regex = new RegExp(`^${pattern.replace(/:([^/]+)/g, (_, name) => { names.push(name); return '([^/]+)'; })}$`);
  const match = pathname.match(regex);
  return match ? Object.fromEntries(names.map((name, i) => [name, decodeURIComponent(match[i + 1])])) : null;
}

function productPayload(input, existing = {}) {
  const payload = {
    sku: clean(input.sku, 30).toUpperCase(), name: clean(input.name), brand: clean(input.brand, 60), category: clean(input.category, 60),
    price: number(input.price, 'Precio'), cost: number(input.cost ?? 0, 'Costo'), minStock: Math.trunc(number(input.minStock ?? 0, 'Stock mínimo')),
    active: input.active === undefined ? (existing.active ?? true) : Boolean(input.active)
  };
  if (!payload.sku || !payload.name || !payload.category) throw httpError(400, 'SKU, nombre y categoría son obligatorios');
  return payload;
}

async function api(req, res, pathname, url) {
  if (req.method === 'GET' && pathname === '/api/health') {
    const db = await readDatabase();
    return json(res, 200, { status: 'ok', storage: usesPostgres() ? 'postgresql' : 'local', updatedAt: db.meta.updatedAt });
  }
  if (req.method === 'POST' && pathname === '/api/auth/login') {
    const input = await body(req); const db = await readDatabase();
    const user = db.users.find((item) => item.username.toLowerCase() === clean(input.username, 40).toLowerCase() && item.active);
    if (!user || !verifyPassword(clean(input.password, 200), user.passwordHash)) throw httpError(401, 'Usuario o contraseña incorrectos');
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, { userId: user.id, expiresAt: Date.now() + 8 * 60 * 60 * 1000 });
    audit(db, user, 'INICIO_SESION', 'session', user.id); await writeDatabase(db);
    return json(res, 200, { token, user: publicUser(user) });
  }
  if (req.method === 'POST' && pathname === '/api/auth/logout') { const { token } = await auth(req); sessions.delete(token); return json(res, 200, { message: 'Sesión cerrada' }); }
  if (req.method === 'GET' && pathname === '/api/auth/me') { const { user } = await auth(req); return json(res, 200, { user: publicUser(user) }); }

  if (req.method === 'GET' && pathname === '/api/dashboard') {
    const { db } = await auth(req, 'dashboard'); const activeProducts = db.products.filter(p => p.active); const activeSales = db.sales.filter(s => !s.cancelled);
    const revenue = activeSales.reduce((sum, sale) => sum + sale.total, 0); const today = new Date().toISOString().slice(0, 10);
    return json(res, 200, { metrics: { products: activeProducts.length, customers: db.customers.filter(c => c.active).length, sales: activeSales.length, revenue, todaySales: activeSales.filter(s => s.date.startsWith(today)).length, inventoryValue: activeProducts.reduce((sum,p)=>sum+p.cost*p.stock,0) }, lowStock: activeProducts.filter(p => p.stock <= p.minStock), recentSales: activeSales.slice(-5).reverse() });
  }

  if (req.method === 'GET' && pathname === '/api/products') { const { db } = await auth(req, 'products:read'); const q = clean(url.searchParams.get('q'), 100).toLowerCase(); return json(res, 200, db.products.filter(p => !q || [p.sku,p.name,p.brand,p.category].some(v => String(v).toLowerCase().includes(q)))); }
  if (req.method === 'POST' && pathname === '/api/products') {
    const { db, user } = await auth(req, 'products:write'); const input = await body(req); const data = productPayload(input);
    if (db.products.some(p => p.sku === data.sku)) throw httpError(409, 'El SKU ya existe');
    const product = { id: nextId(db), ...data, stock: Math.trunc(number(input.stock ?? 0, 'Stock')), createdAt: new Date().toISOString() }; db.products.push(product);
    if (product.stock) db.inventoryMovements.push({ id: nextId(db), productId: product.id, type: 'ENTRADA', quantity: product.stock, previousStock: 0, newStock: product.stock, reason: 'Inventario inicial', user: user.username, date: new Date().toISOString() });
    audit(db,user,'CREAR','product',product.id,product.name); await writeDatabase(db); return json(res,201,product);
  }
  let params = routeMatch(pathname, '/api/products/:id');
  if (params && req.method === 'PUT') {
    const { db,user }=await auth(req,'products:write'); const product=db.products.find(p=>p.id===Number(params.id)); if(!product) throw httpError(404,'Producto no encontrado'); const data=productPayload(await body(req),product);
    if(db.products.some(p=>p.id!==product.id&&p.sku===data.sku)) throw httpError(409,'El SKU ya existe'); Object.assign(product,data); audit(db,user,'EDITAR','product',product.id,product.name); await writeDatabase(db); return json(res,200,product);
  }
  if (params && req.method === 'DELETE') { const {db,user}=await auth(req,'products:write'); const product=db.products.find(p=>p.id===Number(params.id)); if(!product) throw httpError(404,'Producto no encontrado'); product.active=false; audit(db,user,'DESACTIVAR','product',product.id,product.name); await writeDatabase(db); return json(res,200,{message:'Producto desactivado'}); }

  if (req.method === 'POST' && pathname === '/api/inventory/movements') {
    const {db,user}=await auth(req,'inventory:write'); const input=await body(req); const product=db.products.find(p=>p.id===Number(input.productId)&&p.active); if(!product) throw httpError(404,'Producto no encontrado');
    const quantity=Math.trunc(number(input.quantity,'Cantidad',1)); const type=clean(input.type,10).toUpperCase(); if(!['ENTRADA','SALIDA','AJUSTE'].includes(type)) throw httpError(400,'Tipo de movimiento no válido'); const previousStock=product.stock;
    const newStock=type==='ENTRADA'?previousStock+quantity:type==='SALIDA'?previousStock-quantity:quantity; if(newStock<0) throw httpError(409,'Stock insuficiente'); product.stock=newStock;
    const movement={id:nextId(db),productId:product.id,productName:product.name,type,quantity,previousStock,newStock,reason:clean(input.reason,160)||'Ajuste manual',user:user.username,date:new Date().toISOString()}; db.inventoryMovements.push(movement); audit(db,user,'MOVIMIENTO','inventory',movement.id,`${product.name}: ${previousStock} -> ${newStock}`); await writeDatabase(db); return json(res,201,movement);
  }
  if (req.method === 'GET' && pathname === '/api/inventory/movements') { const {db}=await auth(req,'products:read'); return json(res,200,db.inventoryMovements.slice(-200).reverse()); }

  if (req.method === 'GET' && pathname === '/api/customers') { const {db}=await auth(req,'customers:read'); return json(res,200,db.customers); }
  if (req.method === 'POST' && pathname === '/api/customers') { const {db,user}=await auth(req,'customers:write'); const input=await body(req); const customer={id:nextId(db),name:clean(input.name),phone:clean(input.phone,20),email:clean(input.email,100),rfc:clean(input.rfc,13).toUpperCase(),active:true,createdAt:new Date().toISOString()}; if(!customer.name||!customer.phone) throw httpError(400,'Nombre y teléfono son obligatorios'); db.customers.push(customer); audit(db,user,'CREAR','customer',customer.id,customer.name); await writeDatabase(db); return json(res,201,customer); }
  params=routeMatch(pathname,'/api/customers/:id');
  if(params&&req.method==='PUT'){const{db,user}=await auth(req,'customers:write');const customer=db.customers.find(c=>c.id===Number(params.id));if(!customer)throw httpError(404,'Cliente no encontrado');const input=await body(req);Object.assign(customer,{name:clean(input.name),phone:clean(input.phone,20),email:clean(input.email,100),rfc:clean(input.rfc,13).toUpperCase()});if(!customer.name||!customer.phone)throw httpError(400,'Nombre y teléfono son obligatorios');audit(db,user,'EDITAR','customer',customer.id,customer.name);await writeDatabase(db);return json(res,200,customer);}

  if (req.method === 'POST' && pathname === '/api/sales') {
    const {db,user}=await auth(req,'sales:write'); const input=await body(req); if(!Array.isArray(input.items)||!input.items.length) throw httpError(400,'La venta no contiene productos'); const customer=db.customers.find(c=>c.id===Number(input.customerId)&&c.active); if(!customer) throw httpError(404,'Cliente no encontrado');
    const grouped=new Map(); for(const item of input.items){const id=Number(item.productId);const qty=Math.trunc(number(item.quantity,'Cantidad',1));grouped.set(id,(grouped.get(id)||0)+qty);} const items=[];
    for(const [id,quantity] of grouped){const product=db.products.find(p=>p.id===id&&p.active);if(!product)throw httpError(404,`Producto ${id} no encontrado`);if(product.stock<quantity)throw httpError(409,`Stock insuficiente para ${product.name}`);items.push({productId:id,sku:product.sku,name:product.name,quantity,unitPrice:product.price,subtotal:Number((product.price*quantity).toFixed(2))});}
    const subtotal=Number(items.reduce((s,i)=>s+i.subtotal,0).toFixed(2)); const discount=Math.min(number(input.discount??0,'Descuento'),subtotal); const total=Number((subtotal-discount).toFixed(2)); const saleId=nextId(db); const folio=`PE-${String(saleId).padStart(6,'0')}`;
    for(const item of items){const product=db.products.find(p=>p.id===item.productId);const previousStock=product.stock;product.stock-=item.quantity;db.inventoryMovements.push({id:nextId(db),productId:product.id,productName:product.name,type:'SALIDA',quantity:item.quantity,previousStock,newStock:product.stock,reason:`Venta ${folio}`,user:user.username,date:new Date().toISOString()});}
    const sale={id:saleId,folio,date:new Date().toISOString(),customerId:customer.id,customerName:customer.name,items,subtotal,discount,total,paymentMethod:clean(input.paymentMethod,30)||'Efectivo',cashier:user.name,cancelled:false}; db.sales.push(sale);audit(db,user,'CREAR','sale',sale.id,`${folio} $${total}`);await writeDatabase(db);return json(res,201,sale);
  }
  if (req.method === 'GET' && pathname === '/api/reports/sales') { const {db}=await auth(req,'reports:read');const from=url.searchParams.get('from')||'0000-00-00';const to=url.searchParams.get('to')||'9999-99-99';const sales=db.sales.filter(s=>s.date.slice(0,10)>=from&&s.date.slice(0,10)<=to);return json(res,200,{sales,summary:{count:sales.filter(s=>!s.cancelled).length,total:sales.filter(s=>!s.cancelled).reduce((a,s)=>a+s.total,0),cancelled:sales.filter(s=>s.cancelled).length}}); }
  if (req.method === 'GET' && pathname === '/api/reports/inventory') { const {db}=await auth(req,'reports:read');return json(res,200,{products:db.products,stockUnits:db.products.reduce((a,p)=>a+p.stock,0),costValue:db.products.reduce((a,p)=>a+p.cost*p.stock,0),saleValue:db.products.reduce((a,p)=>a+p.price*p.stock,0)}); }

  if (req.method === 'GET' && pathname === '/api/users') { const {db}=await auth(req,'users:write');return json(res,200,db.users.map(publicUser)); }
  if (req.method === 'POST' && pathname === '/api/users') { const{db,user}=await auth(req,'users:write');const input=await body(req);const username=clean(input.username,40).toLowerCase();const role=clean(input.role,20);const password=clean(input.password,200);if(!clean(input.name)||!username||password.length<8||!ROLE_PERMISSIONS[role])throw httpError(400,'Datos inválidos; la contraseña requiere al menos 8 caracteres');if(db.users.some(u=>u.username===username))throw httpError(409,'El usuario ya existe');const created={id:nextId(db),name:clean(input.name),username,passwordHash:passwordHash(password),role,active:true,createdAt:new Date().toISOString()};db.users.push(created);audit(db,user,'CREAR','user',created.id,username);await writeDatabase(db);return json(res,201,publicUser(created)); }
  params=routeMatch(pathname,'/api/users/:id');
  if(params&&req.method==='PUT'){const{db,user}=await auth(req,'users:write');const target=db.users.find(u=>u.id===Number(params.id));if(!target)throw httpError(404,'Usuario no encontrado');const input=await body(req);if(input.role&&!ROLE_PERMISSIONS[input.role])throw httpError(400,'Rol inválido');if(input.role)target.role=input.role;if(input.active!==undefined)target.active=Boolean(input.active);if(input.password){if(String(input.password).length<8)throw httpError(400,'La contraseña requiere al menos 8 caracteres');target.passwordHash=passwordHash(String(input.password));}audit(db,user,'EDITAR','user',target.id,target.username);await writeDatabase(db);return json(res,200,publicUser(target));}

  if(req.method==='POST'&&pathname==='/api/backups'){const{db,user}=await auth(req,'backup:write');const stamp=new Date().toISOString().replace(/[:.]/g,'-');const filename=`pixel-electronics-${stamp}.json`;if(usesPostgres()){await getPostgresPool().query('INSERT INTO pos_backups (filename, data) VALUES ($1, $2::jsonb)',[filename,JSON.stringify(db)]);}else{fs.mkdirSync(BACKUP_DIR,{recursive:true});fs.writeFileSync(path.join(BACKUP_DIR,filename),JSON.stringify(db,null,2));}audit(db,user,'CREAR','backup',filename,filename);await writeDatabase(db);return json(res,201,{filename,message:'Respaldo creado correctamente'});}
  if(req.method==='GET'&&pathname==='/api/audit'){const{db}=await auth(req,'users:write');return json(res,200,db.auditLog.slice(-200).reverse());}
  throw httpError(404,'Ruta no encontrada');
}

function staticFile(req,res,pathname){
  const requested=pathname==='/'?'index.html':pathname.replace(/^\/+/, ''); const resolved=path.resolve(PUBLIC_DIR,requested); if(!resolved.startsWith(path.resolve(PUBLIC_DIR)+path.sep)&&resolved!==path.join(PUBLIC_DIR,'index.html'))throw httpError(403,'Acceso denegado');
  fs.readFile(resolved,(error,data)=>{if(error){res.writeHead(404,{'Content-Type':'text/plain; charset=utf-8'});return res.end('Archivo no encontrado');}const ext=path.extname(resolved);const type={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'application/javascript; charset=utf-8','.svg':'image/svg+xml','.png':'image/png'}[ext]||'application/octet-stream';res.writeHead(200,{'Content-Type':type,'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Content-Security-Policy':"default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:"});res.end(data);});
}

function createServer(){return http.createServer(async(req,res)=>{try{const url=new URL(req.url,'http://localhost');if(url.pathname.startsWith('/api/')){const operation=apiQueue.then(()=>api(req,res,url.pathname,url));apiQueue=operation.catch(()=>{});await operation;}else staticFile(req,res,url.pathname);}catch(error){console.error(error.status?error.message:error);if(!res.headersSent)json(res,error.status||500,{error:error.status?error.message:'Error interno del servidor'});}});}

if(require.main===module){(async()=>{await ensureDatabase();const port=Number(process.env.PORT)||3000;createServer().listen(port,()=>console.log(`Pixel Electronics POS disponible en http://localhost:${port} usando ${usesPostgres()?'PostgreSQL':'almacenamiento local'}`));})().catch(error=>{console.error('No fue posible iniciar el sistema:',error.message);process.exitCode=1;});}
module.exports={createServer,seedDatabase,passwordHash,verifyPassword,ROLE_PERMISSIONS};
