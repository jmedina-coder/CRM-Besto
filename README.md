# BESTO OS · CRM comercial

CRM en español para registrar prospectos, seguir visitas y demos, y convertir ventas confirmadas en clientes. Las fichas conservan el historial de etapas, notas, llamadas, reuniones, correos y mensajes de WhatsApp. El enlace de WhatsApp abre la conversación y el registro del mensaje se hace desde la ficha. La agenda usa la hora de Colombia y los valores comerciales están en COP.

| Rol | Alcance |
| --- | --- |
| Encargado de ventas (`manager`) | Consulta todo el equipo, asigna o reasigna leads, filtra por encargado, importa y elimina contactos. |
| Ventas (`seller`) | Crea, consulta y actualiza las fichas asignadas a su cuenta. |

Los usuarios, sus roles y sus contraseñas viven en la tabla `besto_users` de la base de datos; ni el código ni las variables de entorno nombran a ninguna persona. El servidor aplica los permisos en cada operación. Solo los usuarios activos pueden iniciar sesión, ser responsables de un lead o aparecer en los filtros.

## Ejecutar en local

1. Instala Node.js 24 y ejecuta `npm ci`.
2. Copia `.env.example` a `.env.development.local`. Usa `chmod 600 .env.development.local` para restringir el acceso local.
3. Genera `CRM_SESSION_SECRET` con `openssl rand -hex 32`.
4. Crea al menos un usuario con el script de usuarios (ver **Usuarios y contraseñas**).
5. Ejecuta `npm run dev` y abre `http://localhost:3000`. SQLite crea el archivo de datos local al primer acceso. Para usar Supabase, configura `DATABASE_URL` (ver Despliegue).

## Usuarios y contraseñas

`scripts/set-user.ts` crea o actualiza un usuario y fija su contraseña. Escribe a través del mismo almacén que la aplicación: SQLite local (`CRM_DB_PATH` o `.data/crm.sqlite`) por defecto, y Postgres cuando `DATABASE_URL` está definido. La contraseña se lee solo de la entrada estándar (`--password-stdin`), nunca de los argumentos, y se guarda como hash scrypt.

```bash
read -rs -p 'Contraseña: ' besto_password
printf '\n' >&2
printf '%s' "$besto_password" | node --experimental-strip-types scripts/set-user.ts \
  --id liz --name Liz --role manager --password-stdin
unset besto_password

# Sin cambiar la contraseña: renombrar, cambiar de rol o desactivar.
node --experimental-strip-types scripts/set-user.ts --id liz --active false
```

- `--id` es el nombre de usuario en minúsculas (letras, dígitos, punto, guion o guion bajo; hasta 30). `--name` y `--role` (`manager` o `seller`) son obligatorios al crear.
- Cambiar la contraseña o desactivar a un usuario cierra todas sus sesiones. Un usuario inactivo recibe el mismo error que uno inexistente.
- Node 22 necesita `--experimental-strip-types` para ejecutar archivos `.ts`; con Node 24 (el de producción) puedes omitirlo: `node scripts/set-user.ts ...`.
- Para producción, exporta `DATABASE_URL` (la cadena del Transaction pooler) solo en esa terminal antes de ejecutar el script.

## Importar contactos

El encargado de ventas puede abrir **Importar contactos** desde el Embudo o Contactos. Selecciona un Excel `.xlsx` o CSV UTF-8 de hasta 4 MB, elige el responsable predeterminado y revisa el resumen antes de confirmar.

El formato BESTO usa los encabezados **Código**, **Nombre de la persona**, **Teléfono**, **Correo**, **Nombre del establecimiento** y **Actividad**. El importador reconoce variantes como **Nombre**, **Celular**, **Email** y **Empresa**. El nombre de cada hoja Excel se agrega como etiqueta. Una columna opcional **Responsable** puede indicar el nombre o el usuario de cualquier persona activa del CRM por fila. Las filas repetidas se omiten al volver a cargar el mismo archivo.

## Despliegue

Configura `CRM_SESSION_SECRET` como secreto de Vercel en Production y Preview. Las contraseñas no son variables de entorno: crea los usuarios con `scripts/set-user.ts`. Configura `DATABASE_URL` con la cadena de conexión de Supabase de cada entorno: en el panel de Supabase, **Connect → Connection string → Transaction pooler** (puerto `6543`). El servidor se conecta directo a Postgres; no usa la clave publicable ni la API de datos de Supabase. El CRM crea sus tablas automáticamente y activa RLS sin políticas, así que la API pública no puede leerlas. El esquema también está en `supabase/migrations/` para aplicarlo desde el editor SQL o con `supabase db push`. Vuelve a desplegar después de cambiar un secreto. La protección de despliegues de Vercel y las cuentas del CRM controlan accesos distintos.

## Seguridad

- **Conexión a la base de datos.** El servidor verifica el certificado de Postgres. Si el proveedor usa una CA que Node no conoce, descarga su certificado (en Supabase: **Database → Settings → SSL Configuration**) y guárdalo en `DATABASE_CA_CERT` como PEM, con `\n` en lugar de saltos de línea. `DATABASE_TLS_VERIFY=false` desactiva la verificación; úsalo solo como medida temporal y explícita, porque deja la conexión expuesta a interceptación.
- **Sesiones.** Cada inicio de sesión se guarda en la tabla `besto_sessions`. Cerrar sesión la revoca en el servidor, y cambiar la contraseña de un usuario o desactivarlo invalida todas sus sesiones. La cookie dura 7 días como máximo.
- **Intentos de inicio de sesión.** Cada cuenta admite 8 intentos fallidos cada 15 minutos **por dirección de origen**, y cada dirección admite 20 en total. Así, un desconocido no puede bloquear la cuenta de otra persona. La dirección se lee de `X-Forwarded-For` solo en Vercel o si defines `CRM_TRUST_PROXY=1`; actívalo únicamente detrás de un proxy que añada la dirección real. Sin proxy de confianza, todos los clientes comparten la dirección `local` y solo rige el límite por cuenta.
- **Eliminar contactos.** Solo el encargado de ventas puede eliminar contactos.
- **Cabeceras.** Todas las respuestas llevan CSP, HSTS y aislamiento de origen cruzado (ver `next.config.ts`). La CSP mantiene `unsafe-inline` en scripts y estilos porque Next.js inserta scripts en línea; el resto del origen queda restringido.
- **MCP.** `.mcp.json` conecta Supabase en solo lectura y sin acceso a la cuenta. No lo amplíes en un repositorio compartido.

## Verificación

```bash
npm run check
npm test
npm run build
```

Las pruebas HTTP levantan su propia copia del servidor con una base temporal dentro de `.data/` y generan credenciales de prueba para verificar permisos, historial, concurrencia, persistencia, sesiones, límites de intentos y cabeceras. Se ejecutan de una en una; tardan unos dos minutos.
