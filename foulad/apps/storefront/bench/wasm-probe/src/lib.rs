//! Boundary probe for docs/evidence/storefront-performance.md. Not part of the Worker build; see bench.mjs.
use serde::Deserialize;
use std::fmt::Write;
#[derive(Deserialize)] struct Img { url: String }
#[derive(Deserialize)] struct Price { calculated_amount: f64 }
#[derive(Deserialize)] struct Var { inventory_quantity: Option<i64>, calculated_price: Option<Price> }
#[derive(Deserialize)] struct Prod { handle: String, title: String, thumbnail: Option<String>, #[serde(default)] images: Vec<Img>, #[serde(default)] variants: Vec<Var> }
#[derive(Deserialize)] struct List { products: Vec<Prod> }
static mut OUT: Vec<u8> = Vec::new();
#[no_mangle] pub extern "C" fn alloc(n: usize) -> *mut u8 { let mut v = Vec::<u8>::with_capacity(n); let p = v.as_mut_ptr(); std::mem::forget(v); p }
#[no_mangle] pub extern "C" fn dealloc(p: *mut u8, n: usize) { unsafe { drop(Vec::from_raw_parts(p, 0, n)) } }
fn esc(s: &str, o: &mut String) { for c in s.chars() { match c { '&' => o.push_str("&amp;"), '<' => o.push_str("&lt;"), '>' => o.push_str("&gt;"), '"' => o.push_str("&quot;"), '\'' => o.push_str("&#39;"), _ => o.push(c) } } }
/// Parse a /store/products reply and render a card grid; returns output length (bytes at out_ptr()).
#[no_mangle] pub extern "C" fn cards(p: *const u8, n: usize) -> usize {
  let b = unsafe { std::slice::from_raw_parts(p, n) };
  let l: List = match serde_json::from_slice(b) { Ok(l) => l, Err(_) => return 0 };
  let mut o = String::with_capacity(l.products.len() * 400);
  o.push_str("<div class=\"grid\">");
  for x in &l.products {
    let v = x.variants.first(); let stock = v.and_then(|v| v.inventory_quantity).unwrap_or(0);
    let price = v.and_then(|v| v.calculated_price.as_ref()).map(|p| p.calculated_amount).unwrap_or(0.0);
    o.push_str("<a class=\"card\" href=\"/products/"); esc(&x.handle, &mut o); o.push_str("\"><div class=\"img\">");
    if let Some(t) = x.thumbnail.as_deref().or(x.images.first().map(|i| i.url.as_str())) { o.push_str("<img src=\""); esc(t, &mut o); o.push_str("\" alt=\""); esc(&x.title, &mut o); o.push_str("\" loading=\"lazy\"/>"); }
    o.push_str("</div><div class=\"body\"><h3>"); esc(&x.title, &mut o); let _ = write!(o, "</h3><p class=\"price\">BHD {:.3}</p>", price);
    if stock <= 0 { o.push_str("<p class=\"muted\">Sold out</p>") } o.push_str("</div></a>");
  }
  o.push_str("</div>");
  unsafe { OUT = o.into_bytes(); (*std::ptr::addr_of!(OUT)).len() }
}
#[no_mangle] pub extern "C" fn out_ptr() -> *const u8 { unsafe { (*std::ptr::addr_of!(OUT)).as_ptr() } }
