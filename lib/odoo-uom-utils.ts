/**
 * Shared Odoo UoM & high-precision decimal utilities.
 * - Eliminates IEEE-754 floating-point dust (e.g. 10.8 / 0.6 = 17.999999999999996 -> 18)
 * - Preserves real decimal fractions (e.g. 1.9985, 0.125, 0.002) without rounding to 2 decimals
 * - Supports decimal quantityPerCarton values < 1 (e.g. 0.6 L per 600ml can)
 */

export interface OdooAvailableUom {
  id: number
  name: string
  /** Multiplier to convert 1 unit of this UoM into the product's base UoM (uom_id) */
  factor_to_base: number
  is_base: boolean
}

/**
 * Clean floating-point noise while keeping meaningful decimals (up to maxDecimals, default 4).
 * Never forces rounding like 1.9985 -> 2 or 0.002 -> 0.
 */
export function cleanDecimal(val: number, maxDecimals: number = 4): number {
  const num = Number(val)
  if (!Number.isFinite(num)) return 0
  // Snap values within 1e-9 of an integer (fixes 10.8 / 0.6 = 17.999999999999996 -> 18)
  const nearestInt = Math.round(num)
  if (Math.abs(num - nearestInt) < 1e-9) {
    return Object.is(nearestInt, -0) ? 0 : nearestInt
  }
  const pow = Math.pow(10, maxDecimals)
  const rounded = Math.round((num + Math.sign(num) * Number.EPSILON) * pow) / pow
  return Object.is(rounded, -0) ? 0 : rounded
}

/**
 * Format a number cleanly without forced trailing zeros and without rounding to 2 decimals.
 */
export function formatDecimal(val: number, maxDecimals: number = 4): string {
  const cleaned = cleanDecimal(val, maxDecimals)
  if (Number.isInteger(cleaned)) return String(cleaned)
  return String(cleaned)
}

/**
 * Format a number with English thousands separators while preserving up to maxDecimals places.
 */
export function formatDecimalLocale(val: number, maxDecimals: number = 4): string {
  const cleaned = cleanDecimal(val, maxDecimals)
  return cleaned.toLocaleString("en-US", {
    minimumFractionDigits: 0,
    maximumFractionDigits: maxDecimals,
  })
}

/**
 * Safely normalize quantityPerCarton (allows positive decimal values < 1 such as 0.6, 0.5, 0.25).
 */
export function safePackSize(val: any): number {
  const n = Number(val)
  return Number.isFinite(n) && n > 0 ? cleanDecimal(n, 6) : 1
}

/**
 * Extract the effective base-unit quantity from an Odoo line enriched by the API.
 * Falls back to `quantity * uom_conversion_factor` or raw `quantity`.
 */
export function getLineBaseQuantity(line: any): number {
  if (line && line.base_quantity !== undefined && line.base_quantity !== null && Number.isFinite(Number(line.base_quantity))) {
    return cleanDecimal(Number(line.base_quantity), 6)
  }
  const rawQty = Number(line?.quantity ?? line?.product_qty ?? line?.qty_received ?? 0) || 0
  const factor = Number(line?.uom_conversion_factor)
  if (Number.isFinite(factor) && factor > 0 && factor !== 1) {
    return cleanDecimal(rawQty * factor, 6)
  }
  return cleanDecimal(rawQty, 6)
}

/**
 * Extract the base UoM display name from an enriched Odoo line.
 */
export function getLineBaseUomName(line: any): string {
  if (Array.isArray(line?.base_uom_id) && line.base_uom_id[1]) {
    return String(line.base_uom_id[1])
  }
  if (Array.isArray(line?.product_uom_id) && line.product_uom_id[1]) {
    return String(line.product_uom_id[1])
  }
  if (Array.isArray(line?.product_uom) && line.product_uom[1]) {
    return String(line.product_uom[1])
  }
  return "Units"
}

/**
 * Extract the original UoM display name selected on the Odoo line.
 */
export function getLineOriginalUomName(line: any): string {
  if (Array.isArray(line?.product_uom_id) && line.product_uom_id[1]) {
    return String(line.product_uom_id[1])
  }
  if (Array.isArray(line?.product_uom) && line.product_uom[1]) {
    return String(line.product_uom[1])
  }
  return getLineBaseUomName(line)
}
