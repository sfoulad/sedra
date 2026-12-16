/** Demonstration data only. No live business data is imported into Sedra. */
export const DEMO_TENANTS = [
  {
    // Test fixture for automated suites (CI and the development environment). Not a real business.
    handle: "qa-shop",
    name: "QA Shop (automated tests)",
    default_locale: "en" as const,
    domains: ["qa-shop.demo.sedra"],
    theme: {
      colors: { primary: "#0B1F3A", accent: "#C9A227", background: "#F6F7F9", surface: "#FFFFFF", text: "#0E1726", muted: "#5B6676" },
      radius: "6px",
      font_latin: "Inter",
      font_arabic: "IBM Plex Sans Arabic",
      layout: "grid",
      logo_text: { en: "QA SHOP", ar: "متجر الاختبار" },
    },
    content: {
      announcement: { en: "Free delivery in Bahrain on orders over 20 BHD", ar: "توصيل مجاني في البحرين للطلبات فوق ٢٠ د.ب" },
      hero_title: { en: "Tech essentials, delivered across Bahrain", ar: "أساسيات التقنية، توصيل لجميع أنحاء البحرين" },
      hero_subtitle: { en: "Chargers, audio and smart home gear.", ar: "شواحن وسماعات وأجهزة المنزل الذكي." },
      seo_description: { en: "QA Shop: test fixture for automated checks.", ar: "متجر الاختبار: بيانات اختبار آلية." },
    },
    categories: [
      { key: "power", name: "Power & Charging", name_ar: "الطاقة والشحن" },
      { key: "audio", name: "Audio", name_ar: "الصوتيات" },
      { key: "home", name: "Smart Home", name_ar: "المنزل الذكي" },
    ],
    products: [
      { handle: "gan-charger-65w", title: "GaN Charger 65W", title_ar: "شاحن جان ٦٥ واط", cat: "power", price: 12.5, stock: 40, color: "#C9A227", description: "Compact three-port fast charger.", description_ar: "شاحن سريع صغير بثلاثة منافذ." },
      { handle: "power-bank-20k", title: "Power Bank 20,000 mAh", title_ar: "باور بانك ٢٠٠٠٠ مللي أمبير", cat: "power", price: 15.75, stock: 25, color: "#0B1F3A", description: "USB-C PD power bank.", description_ar: "بطارية متنقلة بشحن سريع." },
      { handle: "usb-c-cable-2m", title: "USB-C Cable 2 m", title_ar: "كابل USB-C بطول ٢ متر", cat: "power", price: 3.25, stock: 120, color: "#5B6676", description: "Braided 100W cable.", description_ar: "كابل مضفّر بقدرة ١٠٠ واط." },
      { handle: "wireless-earbuds", title: "Wireless Earbuds", title_ar: "سماعات لاسلكية", cat: "audio", price: 22.0, stock: 3, color: "#1F6FEB", description: "Noise-cancelling earbuds.", description_ar: "سماعات بخاصية إلغاء الضوضاء." },
      { handle: "smart-plug", title: "Smart Plug (UK)", title_ar: "قابس ذكي (بريطاني)", cat: "home", price: 6.5, stock: 60, color: "#2EA043", description: "Wi-Fi plug with energy monitoring.", description_ar: "قابس واي فاي مع مراقبة الطاقة." },
      { handle: "mini-speaker", title: "Mini Bluetooth Speaker", title_ar: "سماعة بلوتوث صغيرة", cat: "audio", price: 9.95, stock: 15, color: "#8250DF", description: "Water-resistant speaker.", description_ar: "سماعة مقاومة للماء." },
    ],
    promo: { code: "WELCOME10", type: "percentage" as const, value: 10 },
  },
  {
    handle: "midad-store",
    name: "Midad Store",
    default_locale: "ar" as const,
    domains: ["midad-store.demo.sedra"],
    theme: {
      colors: { primary: "#1E4D3A", accent: "#B5651D", background: "#FBF6EC", surface: "#FFFDF8", text: "#2A2118", muted: "#7A6A55" },
      radius: "14px",
      font_latin: "Lora",
      font_arabic: "Amiri",
      layout: "editorial",
      logo_text: { en: "Midad", ar: "مِداد" },
    },
    content: {
      announcement: { en: "Hand-picked calligraphy and stationery", ar: "أدوات خط وقرطاسية مختارة بعناية" },
      hero_title: { en: "The art of writing", ar: "فنّ الكتابة" },
      hero_subtitle: { en: "Inks, qalam pens and notebooks for Arabic calligraphy.", ar: "أحبار وأقلام قصب ودفاتر للخط العربي." },
      seo_description: { en: "Midad Store: Arabic calligraphy supplies in Bahrain.", ar: "متجر مداد: مستلزمات الخط العربي في البحرين." },
    },
    categories: [
      { key: "ink", name: "Inks", name_ar: "الأحبار" },
      { key: "pens", name: "Qalam & Pens", name_ar: "الأقلام" },
      { key: "paper", name: "Paper & Notebooks", name_ar: "الورق والدفاتر" },
    ],
    products: [
      { handle: "black-ink-100ml", title: "Calligraphy Ink, Black 100 ml", title_ar: "حبر خط أسود ١٠٠ مل", cat: "ink", price: 4.5, stock: 50, color: "#2A2118", description: "Traditional soot-based ink.", description_ar: "حبر تقليدي من السُّخام." },
      { handle: "qalam-set", title: "Bamboo Qalam Set", title_ar: "طقم أقلام قصب", cat: "pens", price: 8.0, stock: 20, color: "#B5651D", description: "Five hand-cut reed pens.", description_ar: "خمسة أقلام قصب مبرية يدويًا." },
      { handle: "ahar-paper", title: "Ahar Paper, 20 sheets", title_ar: "ورق مُقَهَّر، ٢٠ ورقة", cat: "paper", price: 11.25, stock: 12, color: "#E8D9B5", description: "Burnished paper for practice.", description_ar: "ورق مصقول للتمرين." },
      { handle: "notebook-a5", title: "Lined Notebook A5", title_ar: "دفتر مسطّر A5", cat: "paper", price: 2.75, stock: 80, color: "#1E4D3A", description: "Right-to-left binding.", description_ar: "تجليد من اليمين إلى اليسار." },
      { handle: "ink-gold", title: "Gold Ink 30 ml", title_ar: "حبر ذهبي ٣٠ مل", cat: "ink", price: 6.95, stock: 2, color: "#C9A227", description: "For illumination (tadhhib).", description_ar: "للتذهيب والزخرفة." },
    ],
    promo: { code: "KHATT15", type: "percentage" as const, value: 15 },
  },
  {
    // The second single-mode permanent QA business (owner decision 2026-11-30). In production it belongs to Sedra-App;
    // locally it is synthetic and serves as the suites' isolation partner. noqat and arab-backup are real Foulad
    // businesses: never seeded or used by suites.
    handle: "qa-sedra-app-1",
    name: "QA Sedra App One (automated tests)",
    default_locale: "en" as const,
    domains: [],
    theme: { colors: { primary: "#0E7C66", accent: "#FFB703", background: "#FFFFFF", surface: "#F1F7F5", text: "#102A26", muted: "#5E7A74" } },
    content: {},
    categories: [{ key: "books", name: "Books", name_ar: "كتب" }, { key: "gifts", name: "Gifts", name_ar: "هدايا" }],
    products: [
      { handle: "test-notebook", title: "Test Notebook", title_ar: "دفتر اختبار", cat: "books", price: 2.5, stock: 20, color: "#0E7C66", description: "Test fixture product.", description_ar: "منتج اختبار." },
      { handle: "test-gift-box", title: "Test Gift Box", title_ar: "علبة هدايا اختبار", cat: "gifts", price: 7.0, stock: 20, color: "#FFB703", description: "Test fixture product.", description_ar: "منتج اختبار." },
    ],
    promo: null,
  },
]

/** Option (b): a marketplace operated by Foulad with independent vendors (demonstration data). */
export const DEMO_MARKETPLACE = {
  handle: "foulad-market",
  name: "Sedra Marketplace",
  default_locale: "en" as const,
  domains: [],
  theme: { colors: { primary: "#7A1F3D", accent: "#E8B04B", background: "#FFFDF9", surface: "#FFFFFF", text: "#24111A", muted: "#7B6670" }, layout: "grid", logo_text: { en: "Sedra Marketplace", ar: "سوق سيدرا" } },
  content: { hero_title: { en: "Local makers, one basket", ar: "صنّاع محليون في سلة واحدة" } },
  vendors: [
    {
      handle: "pearl-crafts", name: "Bahrain Pearl Crafts", name_ar: "حِرف اللؤلؤ البحرينية", commission_rate: 12, owner_email: "owner@pearl-crafts.demo",
      products: [
        { handle: "pearl-bracelet", title: "Freshwater Pearl Bracelet", title_ar: "سوار لؤلؤ", description: "Hand-strung.", price: 18.5, stock: 10 },
        { handle: "dhow-model", title: "Wooden Dhow Model", title_ar: "مجسم سفينة داو", description: "Hand-carved teak.", price: 24.0, stock: 4 },
      ],
    },
    {
      handle: "gulf-roasters", name: "Gulf Coffee Roasters", name_ar: "محمصة الخليج", commission_rate: 8, owner_email: "owner@gulf-roasters.demo",
      products: [
        { handle: "arabic-coffee-250g", title: "Arabic Coffee with Cardamom 250 g", title_ar: "قهوة عربية بالهيل ٢٥٠ غ", description: "Light roast.", price: 4.75, stock: 40 },
        { handle: "dates-box", title: "Khalas Dates Box 500 g", title_ar: "علبة تمر خلاص ٥٠٠ غ", description: "Premium Khalas.", price: 3.9, stock: 25 },
      ],
    },
  ],
}

/**
 * Internal QA marketplace for the automated suites. Test business (never public, never in reports).
 * The automated suites write marketplace orders, vendors and participations here, never in the Sedra Marketplace.
 */
export const QA_MARKETPLACE = {
  handle: "qa-market",
  name: "QA Marketplace (automated tests)",
  default_locale: "en" as const,
  domains: [],
  theme: { colors: { primary: "#334155", accent: "#F59E0B", background: "#FFFFFF", surface: "#F8FAFC", text: "#0F172A", muted: "#64748B" }, layout: "grid", logo_text: { en: "QA MARKET", ar: "سوق الاختبار" } },
  content: {},
  vendors: [
    {
      handle: "qa-vendor-a", name: "QA Vendor A", name_ar: "بائع اختبار أ", commission_rate: 12, owner_email: "owner@qa-vendor-a.example.com",
      products: [
        { handle: "vendor-a-mug", title: "QA Mug", title_ar: "كوب اختبار", description: "Test fixture product.", price: 18.5, stock: 50 },
        { handle: "vendor-a-tote", title: "QA Tote Bag", title_ar: "حقيبة اختبار", description: "Test fixture product.", price: 24.0, stock: 50 },
      ],
    },
    {
      handle: "qa-vendor-b", name: "QA Vendor B", name_ar: "بائع اختبار ب", commission_rate: 8, owner_email: "owner@qa-vendor-b.example.com",
      products: [
        { handle: "vendor-b-coffee", title: "QA Coffee 250 g", title_ar: "قهوة اختبار", description: "Test fixture product.", price: 4.75, stock: 50 },
        { handle: "vendor-b-dates", title: "QA Dates Box", title_ar: "تمر اختبار", description: "Test fixture product.", price: 3.9, stock: 50 },
      ],
    },
  ],
}

/** Businesses that exist only for automated tests and demonstrations (flagged settings.test_business). */
export const TEST_BUSINESS_HANDLES = ["qa-shop", "qa-market", "qa-sedra-app-1"]
