import { cleanDecimal, type OdooAvailableUom } from "@/lib/odoo-uom-utils"

export interface OdooUomRecord {
  id: number
  name: string
  factor: number
  relative_factor?: number
  relative_uom_id?: [number, string] | false
}

/**
 * Compute exact multiplier to convert 1 unit of `fromUom` into `baseUom`.
 * In Odoo 19+, `uom.uom.factor` is directly proportional to size (e.g. g=1, kg=1000, Cartoon-12kg=12000).
 */
export function computeUomConversionFactor(
  fromUom: OdooUomRecord | undefined,
  baseUom: OdooUomRecord | undefined
): number {
  if (!fromUom || !baseUom) return 1
  if (fromUom.id === baseUom.id) return 1

  // Direct relative link to baseUom (exact value stored in Odoo)
  if (
    Array.isArray(fromUom.relative_uom_id) &&
    fromUom.relative_uom_id[0] === baseUom.id &&
    Number(fromUom.relative_factor) > 0
  ) {
    return cleanDecimal(Number(fromUom.relative_factor), 6)
  }

  // Inverse direct relative link (baseUom points to fromUom)
  if (
    Array.isArray(baseUom.relative_uom_id) &&
    baseUom.relative_uom_id[0] === fromUom.id &&
    Number(baseUom.relative_factor) > 0
  ) {
    return cleanDecimal(1 / Number(baseUom.relative_factor), 6)
  }

  // General ratio via Odoo 19 `factor`
  const fromFactor = Number(fromUom.factor)
  const baseFactor = Number(baseUom.factor)
  if (fromFactor > 0 && baseFactor > 0) {
    return cleanDecimal(fromFactor / baseFactor, 6)
  }

  return 1
}

/**
 * Fetch uom.uom records by IDs from Odoo.
 */
export async function fetchOdooUomMap(
  odooCall: (service: string, method: string, args: any[], kwargs?: any) => Promise<any>,
  activeDb: string,
  uid: number,
  apiKey: string,
  uomIds: number[]
): Promise<Map<number, OdooUomRecord>> {
  const map = new Map<number, OdooUomRecord>()
  const uniqueIds = Array.from(new Set(uomIds.map(Number).filter((n) => Number.isFinite(n) && n > 0)))
  if (uniqueIds.length === 0) return map

  try {
    const records = await odooCall("object", "execute_kw", [
      activeDb,
      uid,
      apiKey,
      "uom.uom",
      "search_read",
      [[["id", "in", uniqueIds]]],
      {
        fields: ["id", "name", "factor", "relative_factor", "relative_uom_id"],
        context: { lang: "en_US" },
      },
    ])
    if (Array.isArray(records)) {
      for (const r of records) {
        map.set(Number(r.id), {
          id: Number(r.id),
          name: String(r.name || ""),
          factor: Number(r.factor) || 1,
          relative_factor: r.relative_factor !== undefined ? Number(r.relative_factor) : undefined,
          relative_uom_id: Array.isArray(r.relative_uom_id) ? r.relative_uom_id : false,
        })
      }
    }
  } catch (err) {
    // Fallback for older Odoo versions without relative_factor / relative_uom_id
    try {
      const records = await odooCall("object", "execute_kw", [
        activeDb,
        uid,
        apiKey,
        "uom.uom",
        "search_read",
        [[["id", "in", uniqueIds]]],
        {
          fields: ["id", "name", "factor"],
          context: { lang: "en_US" },
        },
      ])
      if (Array.isArray(records)) {
        for (const r of records) {
          map.set(Number(r.id), {
            id: Number(r.id),
            name: String(r.name || ""),
            factor: Number(r.factor) || 1,
          })
        }
      }
    } catch (fallbackErr) {
      console.warn("Could not fetch uom.uom records:", fallbackErr)
    }
  }

  return map
}

/**
 * Build the list of available UoMs for a product with exact conversion factors to its base UoM.
 */
export function buildAvailableUomsForProduct(
  baseUomTuple: [number, string] | false | undefined,
  extraUomIds: number[] | undefined,
  uomMap: Map<number, OdooUomRecord>
): OdooAvailableUom[] {
  const result: OdooAvailableUom[] = []
  const seen = new Set<number>()

  const baseId = Array.isArray(baseUomTuple) ? Number(baseUomTuple[0]) : 0
  const baseName = Array.isArray(baseUomTuple) ? String(baseUomTuple[1] || "") : ""
  const baseRec = baseId ? uomMap.get(baseId) : undefined

  if (baseId) {
    seen.add(baseId)
    result.push({
      id: baseId,
      name: baseRec?.name || baseName || "Units",
      factor_to_base: 1,
      is_base: true,
    })
  }

  for (const rawId of extraUomIds || []) {
    const uId = Number(rawId)
    if (!uId || seen.has(uId)) continue
    seen.add(uId)
    const uRec = uomMap.get(uId)
    if (!uRec) continue
    result.push({
      id: uId,
      name: uRec.name,
      factor_to_base: computeUomConversionFactor(uRec, baseRec),
      is_base: false,
    })
  }

  return result
}

/**
 * Enrich an array of Odoo lines (approval.product.line or stock.move) with:
 * - base_uom_id: product's primary uom_id
 * - uom_conversion_factor: multiplier from line UoM to base UoM
 * - base_quantity: line quantity converted to base UoM
 * - demand_base_qty / received_base_qty (when demand / received_qty exist)
 * - available_uoms: all allowed UoMs on the product
 * - standard_price / list_price / price_unit (when includePrices=true)
 */
export async function enrichOdooLinesWithUomAndPrices(params: {
  odooCall: (service: string, method: string, args: any[], kwargs?: any) => Promise<any>
  activeDb: string
  uid: number
  apiKey: string
  lines: any[]
  lineUomField?: "product_uom_id" | "product_uom"
  includePrices?: boolean
}): Promise<any[]> {
  const {
    odooCall,
    activeDb,
    uid,
    apiKey,
    lines,
    lineUomField = "product_uom_id",
    includePrices = false,
  } = params

  if (!Array.isArray(lines) || lines.length === 0) return []

  const productIds: number[] = []
  const productCodes: string[] = []
  const uomIdsToFetch: number[] = []

  for (const l of lines) {
    const pId = Array.isArray(l.product_id) ? Number(l.product_id[0]) : Number(l.product_id)
    if (pId > 0) productIds.push(pId)

    const desc = Array.isArray(l.product_id) ? String(l.product_id[1] || "") : String(l.description || "")
    const m = desc.match(/^\[(.*?)\]/)
    if (m && m[1]) productCodes.push(m[1].trim())

    const lineUom = l[lineUomField] || l.product_uom_id || l.product_uom
    if (Array.isArray(lineUom) && Number(lineUom[0]) > 0) {
      uomIdsToFetch.push(Number(lineUom[0]))
    }
    if (Array.isArray(l.allowed_uom_ids)) {
      for (const aId of l.allowed_uom_ids) {
        if (Number(aId) > 0) uomIdsToFetch.push(Number(aId))
      }
    }
  }

  const uniqueProductIds = Array.from(new Set(productIds))
  const uniqueProductCodes = Array.from(new Set(productCodes))

  const productById = new Map<number, any>()
  const productByCode = new Map<string, any>()

  if (uniqueProductIds.length > 0 || uniqueProductCodes.length > 0) {
    const domain: any[] = []
    if (uniqueProductIds.length > 0 && uniqueProductCodes.length > 0) {
      domain.push("|", ["id", "in", uniqueProductIds], ["default_code", "in", uniqueProductCodes])
    } else if (uniqueProductIds.length > 0) {
      domain.push(["id", "in", uniqueProductIds])
    } else {
      domain.push(["default_code", "in", uniqueProductCodes])
    }

    const baseFields = ["id", "default_code", "uom_id"]
    if (includePrices) baseFields.push("standard_price", "list_price")

    let odooProducts: any[] = []
    try {
      odooProducts = await odooCall("object", "execute_kw", [
        activeDb,
        uid,
        apiKey,
        "product.product",
        "search_read",
        [domain],
        {
          fields: [...baseFields, "uom_ids"],
          context: { lang: "en_US" },
        },
      ])
    } catch {
      // Fallback if uom_ids does not exist on older Odoo
      try {
        odooProducts = await odooCall("object", "execute_kw", [
          activeDb,
          uid,
          apiKey,
          "product.product",
          "search_read",
          [domain],
          {
            fields: baseFields,
            context: { lang: "en_US" },
          },
        ])
      } catch (pErr) {
        console.warn("Could not fetch product UoM metadata from Odoo:", pErr)
      }
    }

    if (Array.isArray(odooProducts)) {
      for (const p of odooProducts) {
        productById.set(Number(p.id), p)
        if (p.default_code) {
          productByCode.set(String(p.default_code).trim(), p)
        }
        if (Array.isArray(p.uom_id) && Number(p.uom_id[0]) > 0) {
          uomIdsToFetch.push(Number(p.uom_id[0]))
        }
        if (Array.isArray(p.uom_ids)) {
          for (const uId of p.uom_ids) {
            if (Number(uId) > 0) uomIdsToFetch.push(Number(uId))
          }
        }
      }
    }
  }

  const uomMap = await fetchOdooUomMap(odooCall, activeDb, uid, apiKey, uomIdsToFetch)

  return lines.map((l: any) => {
    const pId = Array.isArray(l.product_id) ? Number(l.product_id[0]) : Number(l.product_id)
    const desc = Array.isArray(l.product_id) ? String(l.product_id[1] || "") : String(l.description || "")
    const m = desc.match(/^\[(.*?)\]/)
    const code = m ? m[1].trim() : ""

    const prod = (pId && productById.get(pId)) || (code && productByCode.get(code)) || null
    const lineUomTuple = l[lineUomField] || l.product_uom_id || l.product_uom || false
    const lineUomId = Array.isArray(lineUomTuple) ? Number(lineUomTuple[0]) : 0

    const baseUomTuple: [number, string] | false =
      prod && Array.isArray(prod.uom_id) ? prod.uom_id : lineUomTuple
    const baseUomId = Array.isArray(baseUomTuple) ? Number(baseUomTuple[0]) : 0

    const lineUomRec = lineUomId ? uomMap.get(lineUomId) : undefined
    const baseUomRec = baseUomId ? uomMap.get(baseUomId) : undefined
    const conversionFactor = computeUomConversionFactor(lineUomRec, baseUomRec)

    const rawQty = Number(l.quantity ?? l.product_qty ?? 0) || 0
    const baseQuantity = cleanDecimal(rawQty * conversionFactor, 6)

    // Combine product uom_ids and line allowed_uom_ids for full multi-UoM list
    const extraUomIds = Array.from(
      new Set([
        ...(Array.isArray(prod?.uom_ids) ? prod.uom_ids : []),
        ...(Array.isArray(l.allowed_uom_ids) ? l.allowed_uom_ids : []),
        ...(lineUomId ? [lineUomId] : []),
      ])
    )
    const availableUoms = buildAvailableUomsForProduct(baseUomTuple, extraUomIds, uomMap)

    const enriched: Record<string, any> = {
      ...l,
      base_uom_id: baseUomTuple,
      uom_conversion_factor: conversionFactor,
      base_quantity: baseQuantity,
      available_uoms: availableUoms,
    }

    if (l.demand !== undefined) {
      enriched.demand_base_qty = cleanDecimal((Number(l.demand) || 0) * conversionFactor, 6)
    }
    if (l.received_qty !== undefined) {
      enriched.received_base_qty = cleanDecimal((Number(l.received_qty) || 0) * conversionFactor, 6)
    }

    if (includePrices) {
      const standard_price = Number(prod?.standard_price || 0)
      const list_price = Number(prod?.list_price || 0)
      const price_unit = standard_price > 0 ? standard_price : list_price > 0 ? list_price : 0
      enriched.standard_price = standard_price
      enriched.list_price = list_price
      enriched.price_unit = price_unit
    }

    return enriched
  })
}
