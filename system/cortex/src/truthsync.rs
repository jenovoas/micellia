use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const GENESIS_SIGNATURE: &str = "genesis";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrderRecord {
    pub id: i32,
    pub tenant_id: String,
    pub timestamp: String,
    pub customer_name: String,
    pub customer_email: String,
    pub items: String,
    pub total_amount: i32,
    pub status: String,
    pub prev_signature: String,
    pub signature: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LedgerRecord {
    pub id: i32,
    pub tenant_id: String,
    pub timestamp: String,
    pub cell_id: String,
    pub state_from: String,
    pub state_to: String,
    pub prev_signature: String,
    pub signature: String,
}

pub fn sha256_hex(data: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data.as_bytes());
    format!("{:x}", hasher.finalize())
}

pub fn compute_order_signature(
    prev_signature: &str,
    tenant_id: &str,
    customer_email: &str,
    items: &str,
    total_amount: i32,
) -> String {
    let payload = format!(
        "{}|{}|{}|{}|{}",
        prev_signature, tenant_id, customer_email, items, total_amount
    );
    format!("sha256:{}", sha256_hex(&payload))
}

pub fn compute_order_status_signature(
    prev_signature: &str,
    tenant_id: &str,
    order_id: i32,
    new_status: &str,
) -> String {
    let payload = format!("{}|{}|{}|{}", prev_signature, tenant_id, order_id, new_status);
    format!("sha256:{}", sha256_hex(&payload))
}

pub fn compute_ledger_signature(
    prev_signature: &str,
    tenant_id: &str,
    cell_id: &str,
    state_from: &str,
    state_to: &str,
) -> String {
    let payload = format!(
        "{}|{}|{}|{}|{}",
        prev_signature, tenant_id, cell_id, state_from, state_to
    );
    format!("sha256:{}", sha256_hex(&payload))
}

pub fn verify_ledger_chain(entries: &[LedgerRecord]) -> bool {
    let mut expected_prev = GENESIS_SIGNATURE;
    for entry in entries {
        if entry.prev_signature != expected_prev {
            return false;
        }
        let expected_sig = compute_ledger_signature(
            &entry.prev_signature,
            &entry.tenant_id,
            &entry.cell_id,
            &entry.state_from,
            &entry.state_to,
        );
        if entry.signature != expected_sig {
            return false;
        }
        expected_prev = entry.signature.as_str();
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ledger_chain_verifies_valid_sequence_and_detects_tampering() {
        let sig1 = compute_ledger_signature(GENESIS_SIGNATURE, "micelia", "cell_001", "INCUBACION", "INDUCCION");
        let sig2 = compute_ledger_signature(&sig1, "micelia", "cell_001", "INDUCCION", "FRUCTIFICACION");

        let mut chain = vec![
            LedgerRecord {
                id: 1,
                tenant_id: "micelia".to_string(),
                timestamp: "2026-12-18T00:00:00Z".to_string(),
                cell_id: "cell_001".to_string(),
                state_from: "INCUBACION".to_string(),
                state_to: "INDUCCION".to_string(),
                prev_signature: GENESIS_SIGNATURE.to_string(),
                signature: sig1,
            },
            LedgerRecord {
                id: 2,
                tenant_id: "micelia".to_string(),
                timestamp: "2026-12-18T00:01:00Z".to_string(),
                cell_id: "cell_001".to_string(),
                state_from: "INDUCCION".to_string(),
                state_to: "FRUCTIFICACION".to_string(),
                prev_signature: "".to_string(),
                signature: sig2,
            },
        ];
        chain[1].prev_signature = chain[0].signature.clone();

        assert!(verify_ledger_chain(&chain));

        // Alterar tenant_id o estado rompe la cadena
        chain[1].tenant_id = "otro_tenant".to_string();
        assert!(!verify_ledger_chain(&chain));
    }
}
