use std::{
    io::Write,
    process::{Command, Output, Stdio},
    time::{SystemTime, UNIX_EPOCH},
};

async fn pg_client(url: &str) -> tokio_postgres::Client {
    let (client, connection) = tokio_postgres::connect(url, tokio_postgres::NoTls)
        .await
        .expect("conectar a PostgreSQL de prueba");
    tokio::spawn(async move {
        let _ = connection.await;
    });
    client
}

fn run_create_admin(url: &str, tenant: &str, email: &str, password: &str) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_cortex"))
        .args([
            "create-admin",
            "--email",
            email,
            "--name",
            "Dueño Micelia",
            "--tenant",
            tenant,
        ])
        .env("DATABASE_URL", url)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("ejecutar cortex create-admin");
    child
        .stdin
        .take()
        .expect("stdin")
        .write_all(format!("{password}\n").as_bytes())
        .expect("escribir contraseña por stdin");
    child.wait_with_output().expect("esperar create-admin")
}

#[tokio::test]
async fn create_admin_cli_reads_stdin_hashes_bcrypt_and_is_idempotent() {
    let Some(url) = std::env::var("MICELIA_TEST_DATABASE_URL")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
    else {
        eprintln!("MICELIA_TEST_DATABASE_URL no definido; se omite prueba CLI PostgreSQL");
        return;
    };
    let setup = pg_client(&url).await;
    setup
        .execute("SELECT pg_advisory_lock($1)", &[&130130_i64])
        .await
        .unwrap();
    setup
        .batch_execute(include_str!("../../migrations/001_admin_users.sql"))
        .await
        .expect("aplicar migración en PostgreSQL efímero");
    setup
        .execute("SELECT pg_advisory_unlock($1)", &[&130130_i64])
        .await
        .unwrap();

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tenant = format!("clitest{nanos}");
    let email = "owner.bootstrap@micelia.test";
    let password_one = "clave-owner-segura-123";
    let password_two = "otra-clave-distinta-456";

    let first = run_create_admin(&url, &tenant, email, password_one);
    let first_stdout = String::from_utf8_lossy(&first.stdout);
    let first_stderr = String::from_utf8_lossy(&first.stderr);
    assert!(
        first.status.success(),
        "primer bootstrap falló: {first_stderr}"
    );
    assert!(first_stdout.contains("Administrador creado"));
    assert!(!first_stdout.contains(password_one));
    assert!(!first_stderr.contains(password_one));

    let db = pg_client(&url).await;
    let row = db
        .query_one(
            "SELECT id, role, active, password_hash FROM admin_users
             WHERE tenant_id = $1 AND lower(email) = lower($2)",
            &[&tenant, &email],
        )
        .await
        .expect("fila de administrador creada");
    let hash_one: String = row.get(3);
    assert_eq!(row.get::<_, String>(1), "admin");
    assert!(row.get::<_, bool>(2));
    assert!(bcrypt::verify(password_one, &hash_one).unwrap());
    assert!(!bcrypt::verify(password_two, &hash_one).unwrap());

    let second = run_create_admin(&url, &tenant, email, password_two);
    let second_stdout = String::from_utf8_lossy(&second.stdout);
    let second_stderr = String::from_utf8_lossy(&second.stderr);
    assert!(
        second.status.success(),
        "segundo bootstrap falló: {second_stderr}"
    );
    assert!(second_stdout.contains("ya existe"));
    assert!(!second_stdout.contains(password_one));
    assert!(!second_stdout.contains(password_two));
    assert!(!second_stderr.contains(password_one));
    assert!(!second_stderr.contains(password_two));

    let count: i64 = db
        .query_one(
            "SELECT COUNT(*) FROM admin_users
             WHERE tenant_id = $1 AND lower(email) = lower($2)",
            &[&tenant, &email],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(count, 1, "no debe duplicar el administrador");
    let hash_after: String = db
        .query_one(
            "SELECT password_hash FROM admin_users
             WHERE tenant_id = $1 AND lower(email) = lower($2)",
            &[&tenant, &email],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(
        hash_after, hash_one,
        "la segunda ejecución no debe cambiar la contraseña"
    );
    assert!(bcrypt::verify(password_one, &hash_after).unwrap());
    assert!(!bcrypt::verify(password_two, &hash_after).unwrap());
}
