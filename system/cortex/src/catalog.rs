//! Catálogo y precios: única fuente para la API y la web (`catalog.json`).
//! Todos los montos son enteros en CLP.

use serde::Deserialize;

const CATALOG_JSON: &str = include_str!("../catalog.json");
const MAX_LINES: usize = 50;
const MAX_QUANTITY: u32 = 100;

#[derive(Debug, Deserialize)]
pub struct Product {
    pub id: String,
    pub name: String,
    pub price: u32,
}

#[derive(Debug, Deserialize, serde::Serialize, Clone)]
pub struct OrderLine {
    pub product_id: String,
    pub quantity: u32,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Quote {
    pub items: String,
    pub total_amount: i32,
}

/// Catálogo completo tal como se publica en `/api/store/catalog`.
pub fn published() -> serde_json::Value {
    serde_json::from_str(CATALOG_JSON).expect("catalog.json inválido")
}

/// Calcula detalle y total a partir de las líneas pedidas. `None` si no hay
/// líneas, algún producto no existe o alguna cantidad está fuera de rango.
pub fn quote(lines: &[OrderLine]) -> Option<Quote> {
    if lines.is_empty() || lines.len() > MAX_LINES {
        return None;
    }
    let products: Vec<Product> = serde_json::from_str(CATALOG_JSON).expect("catalog.json inválido");
    let mut details = Vec::with_capacity(lines.len());
    let mut total: u32 = 0;
    for line in lines {
        if line.quantity == 0 || line.quantity > MAX_QUANTITY {
            return None;
        }
        let product = products.iter().find(|p| p.id == line.product_id)?;
        total = total.checked_add(product.price.checked_mul(line.quantity)?)?;
        details.push(format!("{} x{}", product.name, line.quantity));
    }
    Some(Quote {
        items: details.join(", "),
        total_amount: i32::try_from(total).ok()?,
    })
}
