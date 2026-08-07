# Pixel Electronics POS

Sistema web de punto de venta basado en los requisitos de las prácticas de Administración de Proyectos de TI. Incluye autenticación, roles, productos, inventario en tiempo real, clientes, ventas, tickets, reportes, auditoría y respaldos. En producción utiliza PostgreSQL (Neon) y en desarrollo puede funcionar con almacenamiento local.

## Inicio rápido

Requiere Node.js 18 o posterior.

```powershell
cd backend
npm install
npm start
```

Después abre `http://localhost:3000`.

## Usuarios iniciales

| Rol | Usuario | Contraseña |
| --- | --- | --- |
| Administrador | `admin` | `Admin123!` |
| Cajero | `cajero` | `Caja123!` |
| Empleado de inventario | `empleado` | `Stock123!` |

El administrador debe crear credenciales propias y cambiar las contraseñas de demostración antes de un uso real.

## Manual de usuario

- **Resumen:** muestra ingresos, ventas, valor de inventario, alertas de stock y actividad reciente.
- **Punto de venta:** selecciona productos, ajusta cantidades, elige cliente y método de pago, aplica un descuento opcional y cobra. Al finalizar se genera un ticket imprimible y se descuenta el inventario.
- **Productos:** permite registrar, buscar, editar y desactivar productos. Los SKU no se pueden repetir.
- **Inventario:** registra entradas, salidas y ajustes. Cada movimiento conserva fecha, usuario, motivo y existencias anterior/nueva.
- **Clientes:** registra y edita nombre, teléfono, correo y RFC.
- **Reportes:** filtra ventas por rango de fechas, muestra totales y exporta un CSV compatible con Excel.
- **Usuarios:** el administrador crea cuentas, asigna roles, activa/desactiva accesos, cambia contraseñas y consulta la bitácora.
- **Respaldos:** el botón de la barra lateral crea una copia JSON en `backend/data/backups`.

## Roles y permisos

- **Administrador:** acceso completo a catálogo, ventas, inventario, clientes, reportes, usuarios, auditoría y respaldos.
- **Cajero:** ventas y gestión de clientes; puede consultar productos.
- **Empleado:** consulta de productos y movimientos de inventario.

Los permisos se validan en el servidor; ocultar botones en la interfaz no es el mecanismo de seguridad.

## Manual técnico

La aplicación usa Node.js y una API HTTP. Cuando está definida la variable `DATABASE_URL`, los datos se conservan en PostgreSQL y los respaldos se guardan en la tabla `pos_backups`. Sin esa variable, el desarrollo local utiliza `backend/data/database.json`. Las contraseñas se derivan con `scrypt`, las sesiones usan tokens aleatorios con vencimiento de ocho horas y las operaciones importantes generan eventos de auditoría.

Estructura:

```text
backend/
  server.js        Servidor, API, autorización y persistencia
  server.test.js   Pruebas funcionales CP01-CP14
  data/            Almacenamiento local alternativo para desarrollo
public/
  index.html       Interfaz accesible y responsiva
  app.js           Cliente de la API y lógica de presentación
  styles.css       Sistema visual y adaptación móvil/impresión
```

Para ejecutar las pruebas:

```powershell
cd backend
npm test
```

Las pruebas usan una base temporal y no modifican la información operativa.

## Seguridad y operación

- Se validan tipos, cantidades, stock, SKU únicos, contraseñas y permisos en el backend.
- Una venta verifica todo el carrito antes de modificar existencias.
- En producción, la persistencia se realiza en PostgreSQL mediante `DATABASE_URL`; el modo local usa reemplazo atómico del archivo JSON.
- Las rutas estáticas bloquean recorridos fuera de la carpeta pública y sirven cabeceras de seguridad.
- Para producción multiusuario de alto volumen se recomienda sustituir el archivo JSON por PostgreSQL/MySQL, usar HTTPS y almacenar sesiones en Redis.
