//! Comando de bootstrap para crear el primer administrador del panel.
//!
//! La contraseña se lee únicamente de stdin (sin eco si es terminal), se valida,
//! se hashea con bcrypt y nunca se imprime ni se guarda en claro. El comando es
//! idempotente: si el correo ya existe en el tenant no modifica la cuenta.

use std::io::{self, BufRead, IsTerminal, Write};

use crate::admin_users::{
    hash_password, normalize_email, normalize_name, validate_password, AdminUsersStore,
};
use crate::auth::{is_valid_tenant_id, parse_non_empty_env};

const DEFAULT_ADMIN_NAME: &str = "Administrador";

enum ParsedCommand {
    Help,
    CreateAdmin {
        email: String,
        name: String,
        tenant: String,
    },
}

struct EchoGuard {
    fd: i32,
    original: libc::termios,
}

impl Drop for EchoGuard {
    fn drop(&mut self) {
        unsafe {
            libc::tcsetattr(self.fd, libc::TCSANOW, &self.original);
        }
    }
}

fn usage() -> &'static str {
    "Uso:\n  cortex create-admin --email <correo> [--name <nombre>] [--tenant <tenant>]\n\n\
     La contraseña se solicita por stdin sin eco y no se registra ni muestra.\n\
     Requiere la migración system/migrations/001_admin_users.sql aplicada y DATABASE_URL.\n"
}

fn parse_args(args: &[String]) -> Result<ParsedCommand, String> {
    if args.is_empty() || matches!(args[0].as_str(), "-h" | "--help" | "help") {
        return Ok(ParsedCommand::Help);
    }
    if args[0] != "create-admin" {
        return Err(format!("Subcomando desconocido: {}", args[0]));
    }
    let mut email: Option<String> = None;
    let mut name: Option<String> = None;
    let mut tenant: Option<String> = None;
    let default_tenant = parse_non_empty_env(std::env::var("DEFAULT_TENANT_ID").ok())
        .filter(|t| is_valid_tenant_id(t))
        .unwrap_or_else(|| "micelia".to_string());

    let mut index = 1;
    while index < args.len() {
        let flag = args[index].as_str();
        let Some(value) = args.get(index + 1) else {
            return Err(format!("Falta valor para {flag}"));
        };
        match flag {
            "--email" => {
                if email.replace(value.clone()).is_some() {
                    return Err("--email fue especificado más de una vez".to_string());
                }
            }
            "--name" => {
                if name.replace(value.clone()).is_some() {
                    return Err("--name fue especificado más de una vez".to_string());
                }
            }
            "--tenant" => {
                if tenant.replace(value.clone()).is_some() {
                    return Err("--tenant fue especificado más de una vez".to_string());
                }
            }
            _ => return Err(format!("Opción desconocida: {flag}")),
        }
        index += 2;
    }

    let email = email.ok_or_else(|| "Falta --email".to_string())?;
    let tenant = tenant.unwrap_or(default_tenant);
    if !is_valid_tenant_id(&tenant) {
        return Err("El tenant indicado no es válido".to_string());
    }
    Ok(ParsedCommand::CreateAdmin {
        email,
        name: name.unwrap_or_else(|| DEFAULT_ADMIN_NAME.to_string()),
        tenant,
    })
}

fn strip_newline(mut value: String) -> String {
    if value.ends_with('\n') {
        value.pop();
        if value.ends_with('\r') {
            value.pop();
        }
    }
    value
}

fn read_password_from_stdin(prompt: &str) -> Result<String, String> {
    let stdin = io::stdin();
    if !stdin.is_terminal() {
        let mut line = String::new();
        stdin
            .lock()
            .read_line(&mut line)
            .map_err(|_| "No se pudo leer la contraseña desde stdin".to_string())?;
        return Ok(strip_newline(line));
    }

    let fd = libc::STDIN_FILENO;
    let mut original: libc::termios = unsafe { std::mem::zeroed() };
    if unsafe { libc::tcgetattr(fd, &mut original) } != 0 {
        return Err("No se pudo acceder a la terminal para leer la contraseña".to_string());
    }
    let mut no_echo = original;
    no_echo.c_lflag &= !libc::ECHO;
    if unsafe { libc::tcsetattr(fd, libc::TCSANOW, &no_echo) } != 0 {
        return Err("No se pudo desactivar el eco de la terminal".to_string());
    }
    let guard = EchoGuard { fd, original };
    eprint!("{prompt}");
    let _ = io::stderr().flush();
    let mut line = String::new();
    let read_result = stdin.lock().read_line(&mut line);
    eprintln!();
    drop(guard);
    read_result.map_err(|_| "No se pudo leer la contraseña desde stdin".to_string())?;
    Ok(strip_newline(line))
}

fn error_message(error: crate::auth::AuthError) -> String {
    error.message.to_string()
}

pub async fn run_cli(args: Vec<String>) -> i32 {
    match parse_args(&args) {
        Ok(ParsedCommand::Help) => {
            print!("{}", usage());
            0
        }
        Ok(ParsedCommand::CreateAdmin {
            email,
            name,
            tenant,
        }) => match run_create_admin(&email, &name, &tenant).await {
            Ok(()) => 0,
            Err(message) => {
                eprintln!("Error: {message}");
                1
            }
        },
        Err(message) => {
            eprintln!("Error: {message}\n\n{}", usage());
            2
        }
    }
}

async fn run_create_admin(email: &str, name: &str, tenant: &str) -> Result<(), String> {
    let email = normalize_email(email).map_err(error_message)?;
    let name = normalize_name(name).map_err(error_message)?;
    let pg_url = std::env::var("DATABASE_URL").unwrap_or_else(|_| crate::PG_URL.to_string());

    let (client, connection) = tokio_postgres::connect(&pg_url, tokio_postgres::NoTls)
        .await
        .map_err(|_| "No se pudo conectar a PostgreSQL".to_string())?;
    tokio::spawn(async move {
        let _ = connection.await;
    });
    let store = AdminUsersStore::with_pg(false, client);

    if let Some(existing) = store
        .find_user_dto_by_email(tenant, &email)
        .await
        .map_err(error_message)?
    {
        println!(
            "Administrador ya existe: id={} email={} tenant={}; sin cambios",
            existing.id, existing.email, tenant
        );
        return Ok(());
    }

    let password = read_password_from_stdin(&format!("Contraseña para {email}: "))?;
    validate_password(&password).map_err(error_message)?;
    let password_hash = hash_password(password).await.map_err(error_message)?;
    let (user, created) = store
        .ensure_admin(tenant, &email, &name, &password_hash)
        .await
        .map_err(error_message)?;
    if created {
        println!(
            "Administrador creado: id={} email={} tenant={}",
            user.id, user.email, tenant
        );
    } else {
        println!(
            "Administrador ya existe: id={} email={} tenant={}; sin cambios",
            user.id, user.email, tenant
        );
    }
    Ok(())
}
