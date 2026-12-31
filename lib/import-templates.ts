export type ImportType =
  | "BANK_STATEMENT"
  | "REVENUE_POS"
  | "OPENING_BALANCE"
  | "PRODUCTION"
  | "WASTE"
  | "ASSET_STOCKTAKE"
  | "PAYROLL"
  | "MASTER_DATA"
  | "INVENTORY_ITEM"
  | "INVENTORY_TRANSACTION"
  | "BOM"
  | "STOCKTAKE"
  | "ASSET"
  | "VOUCHER"
  | "INTERNAL_TRANSFER"
  | "DEBT_OPENING";

export const masterDataImportTypes = [
  "BRANCH",
  "DEPARTMENT",
  "WAREHOUSE",
  "PARTNER",
  "MONEY_SOURCE",
  "PNL_GROUP",
  "PNL_ITEM",
  "REVENUE_EXPENSE_CATEGORY",
  "ASSET_GROUP",
  "INVENTORY_ITEM_GROUP",
  "ACCOUNTING_PERIOD",
  "DOCUMENT_TYPE",
  "DOCUMENT_NUMBER_RULE",
  "SYSTEM_PARAM",
] as const;

export function isMasterDataImportType(value: string) {
  return (masterDataImportTypes as readonly string[]).includes(value);
}

/** "hour": giờ trong ngày 0–23 (lib/import-date.ts parseImportHour). "time": giờ:phút "HH:MM" (parseImportTime). */
export type ImportFieldType = "text" | "date" | "number" | "integer" | "hour" | "time";

export type ImportFieldDefinition = {
  field: string;
  label: string;
  required: boolean;
  type: ImportFieldType;
  aliases: string[];
  hiddenFromMapping?: boolean;
  /**
   * Tên cột chỉ nhận khi TRÙNG KHÍT (không nhận khớp phần đầu). Dùng cho tên quá ngắn: "Khách"
   * khớp phần đầu thì vớ luôn cột "Khách hàng" (tên khách) rồi báo lỗi không phải số.
   */
  exactAliases?: string[];
  /**
   * File BẮT BUỘC có cột này nhưng ô được để trống (số trống = 0). Dùng cho cột tiền phí/thuế của
   * file POS: khách bắt mọi cột phải có (23/11/2026) mà dòng không có phí thì ô vẫn để trống.
   */
  requiredColumn?: boolean;
  /** In ra cột Ghi chú của sheet "Huong dan" trong file mẫu — chỗ người dùng tra khi không biết điền gì. */
  note?: string;
};

export type ImportTemplateDefinition = {
  code: string;
  importType: ImportType;
  name: string;
  description: string;
  fields: ImportFieldDefinition[];
  preferredSheetNames?: string[];
  sectionMarkers?: string[];
  stopSectionMarkers?: string[];
  defaultValues?: Record<string, string | number>;
  /**
   * Gộp các dòng chi tiết thành một dòng cho mỗi tổ hợp chiều nghiệp vụ, cộng dồn các cột số.
   * Dùng cho file xuất thẳng từ máy bán hàng: mỗi món ăn là một dòng, nhưng kế toán chỉ cần
   * doanh thu theo ngày và theo phương thức thanh toán.
   */
  aggregate?: { by: string[]; sum: string[] };
};

/** Mẫu "Cập nhật bổ sung mặt hàng" — cùng importType INVENTORY_ITEM, chỉ sửa mã đã có. */
export const INVENTORY_ITEM_UPDATE_TEMPLATE = "INVENTORY_ITEM_UPDATE_V1";

export const importTemplates: ImportTemplateDefinition[] = [
  {
    code: "BANK_STATEMENT_STANDARD_V1",
    importType: "BANK_STATEMENT",
    name: "Sao kê ngân hàng chuẩn",
    description: "Template sao kê ngân hàng gồm ngày, tài khoản, số tham chiếu, diễn giải, ghi nợ/có.",
    preferredSheetNames: ["Import chuyển khoản", "Sao kê", "Bank statement"],
    fields: [
      {
        field: "transaction_date",
        label: "Ngày giao dịch",
        required: true,
        type: "date",
        aliases: ["ngay giao dich", "ngay gd", "ngay hach toan", "accounting date", "transaction date", "date"],
      },
      {
        field: "bank_account",
        label: "Tài khoản",
        // Có thể suy ra từ Nguồn tiền cộng/tổng trong file đã phân loại.
        required: false,
        type: "text",
        aliases: ["tai khoan ngan hang", "bank account"],
      },
      {
        field: "transaction_code",
        label: "Số tham chiếu",
        required: true,
        type: "text",
        aliases: ["so tham chieu", "so giao dich", "ma giao dich", "transaction number", "ref no", "reference", "transaction code"],
      },
      {
        field: "description",
        label: "Diễn giải",
        required: true,
        type: "text",
        aliases: ["dien giai", "noi dung", "mo ta giao dich", "mo ta giao dich transaction description", "transaction description", "description", "content"],
      },
      {
        field: "debit_amount",
        label: "Ghi nợ",
        required: false,
        type: "number",
        aliases: ["ghi no", "no", "rut tien", "debit", "withdrawal", "money out"],
      },
      {
        field: "credit_amount",
        label: "Ghi có",
        required: false,
        type: "number",
        aliases: ["ghi co", "co", "nop tien", "credit", "deposit", "money in"],
      },
      {
        field: "balance_after",
        label: "Số dư",
        required: false,
        type: "number",
        aliases: ["so du", "balance", "balance after", "closing balance"],
      },
      {
        field: "branch_code",
        label: "Cửa hàng",
        required: false,
        type: "text",
        aliases: ["chi nhanh", "branch", "branch code"],
      },
      {
        field: "partner_hint",
        label: "Gợi ý đối tác",
        required: false,
        type: "text",
        aliases: ["goi y doi tac", "doi tac", "ten tai khoan doi ung", "corresponsive name", "partner", "partner hint"],
      },
      {
        // Khai ngay trên file để giao dịch được phân loại từ lúc import, không phải đợi đối soát.
        field: "category_code",
        label: "Loại thu/chi",
        required: false,
        type: "text",
        aliases: ["loai thu chi", "loai thu/chi", "khoan muc", "khoan muc thu chi", "danh muc thu chi", "category", "category code"],
      },
      {
        field: "source_date",
        label: "Ngày nguồn tiền",
        required: false,
        type: "date",
        aliases: ["ngay nguon tien", "ngay nguon", "source date"],
      },
      {
        field: "revenue_date",
        label: "Ngày doanh thu",
        required: false,
        type: "date",
        aliases: ["ngay doanh thu", "ngay dt", "revenue date"],
      },
      {
        field: "summary_money_source_code",
        label: "Nguồn tiền tổng",
        required: false,
        type: "text",
        aliases: ["nguon tien tong", "nguon tong", "summary money source", "source fund total"],
      },
      {
        field: "increase_money_source_code",
        label: "Cộng nguồn tiền chi tiết",
        required: false,
        type: "text",
        aliases: ["cong nguon tien chi tiet", "cong nguon chi tiet", "increase money source", "credit detail method"],
      },
      {
        field: "decrease_money_source_code",
        label: "Trừ nguồn tiền chi tiết",
        required: false,
        type: "text",
        aliases: ["tru nguon tien chi tiet", "tru nguon chi tiet", "decrease money source", "debit detail method"],
      },
      {
        field: "operation_type",
        label: "Loại nghiệp vụ đích",
        required: false,
        type: "text",
        aliases: ["loai nghiep vu dich", "loai nghiep vu", "nghiep vu dich", "operation type", "target operation"],
      },
      {
        field: "partner_code",
        label: "Mã đối tác",
        required: false,
        type: "text",
        aliases: ["ma doi tac", "ma ncc", "ma khach hang", "nha cung cap", "partner code", "supplier code", "customer code"],
      },
      {
        // Hai cột tách chiều công nợ theo yêu cầu khách: "Mã đối tác" cũ không nói được dòng
        // tiền ra là trả nợ NCC hay chi hộ cho đối tác phải thu. Khai một trong hai cột này
        // là đủ để hệ thống suy Loại nghiệp vụ đích công nợ, không cần khai Mã công nợ.
        field: "payable_partner_code",
        label: "Mã đối tác (phải trả)",
        required: false,
        type: "text",
        aliases: ["ma doi tac phai tra", "doi tac phai tra", "phai tra", "payable partner", "ap partner"],
      },
      {
        field: "receivable_partner_code",
        label: "Mã đối tác (phải thu)",
        required: false,
        type: "text",
        aliases: ["ma doi tac phai thu", "doi tac phai thu", "phai thu", "receivable partner", "ar partner"],
      },
      {
        field: "pnl_item_code",
        label: "Hạng mục P&L",
        required: false,
        type: "text",
        aliases: ["hang muc p&l", "hang muc pnl", "ma p&l", "ma pnl", "chi phi p&l", "pnl item", "pnl item code"],
      },
      {
        field: "debt_reference",
        label: "Mã công nợ",
        required: false,
        type: "text",
        aliases: ["ma cong no", "tham chieu cong no", "debt reference", "debt code"],
      },
      {
        field: "deposit_code",
        label: "Mã tiền cọc",
        required: false,
        type: "text",
        aliases: ["ma tien coc", "ma coc", "deposit code", "deposit reference"],
      },
      {
        field: "gross_amount",
        label: "Gross doanh thu Ví",
        required: false,
        type: "number",
        aliases: ["gross doanh thu vi", "gross vi", "doanh thu gross vi", "wallet gross", "gross amount"],
      },
      {
        field: "grab_expense_amount",
        label: "Phí Grab",
        required: false,
        type: "number",
        aliases: ["phi grab", "chi phi grab", "grab expense", "grab fee"],
      },
      {
        field: "card_fee_amount",
        label: "Phí cà thẻ/Ví khác",
        required: false,
        type: "number",
        aliases: ["phi ca the", "phi vi khac", "phi the vi", "card fee", "wallet fee"],
      },
    ],
  },
  {
    code: "REVENUE_POS_STANDARD_V1",
    importType: "REVENUE_POS",
    name: "Doanh thu POS chuẩn",
    description: "Template doanh thu theo ngày, chi nhánh, kênh dine-in/takeaway/delivery và phương thức thanh toán.",
    fields: [
      {
        field: "sale_date",
        label: "Ngày bán",
        required: true,
        type: "date",
        aliases: ["ngay ban", "ngay", "sale date", "business date"],
      },
      {
        field: "sale_hour",
        label: "Giờ bán",
        required: false,
        type: "hour",
        aliases: ["gio ban", "gio", "gio hoa don", "gio thanh toan", "sale hour", "sale time"],
        note: "Không bắt buộc. Cột Thời gian có kèm giờ (31/08/2026 10:23) thì hệ thống tự đọc giờ, hoặc khai cột Giờ riêng. Có giờ thì rã nguyên liệu được tới đúng giờ chốt kiểm kê.",
      },
      {
        field: "branch_code",
        label: "Cửa hàng",
        required: true,
        type: "text",
        aliases: ["chi nhanh", "branch", "branch code", "store"],
      },
      {
        field: "channel",
        label: "Kênh bán",
        required: false,
        type: "text",
        aliases: ["kenh ban", "channel", "sales channel"],
      },
      {
        field: "revenue_source",
        label: "Nguồn doanh thu",
        required: true,
        type: "text",
        aliases: ["nguon doanh thu", "revenue source", "source"],
      },
      {
        field: "payment_method",
        label: "Phương thức thanh toán",
        required: true,
        type: "text",
        aliases: ["phuong thuc thanh toan", "payment method", "payment", "method"],
      },
      {
        field: "order_count",
        label: "Số bill",
        required: false,
        type: "integer",
        aliases: ["so bill", "so don", "order count", "bill count"],
      },
      {
        field: "guest_count",
        label: "Số khách",
        required: false,
        type: "integer",
        aliases: ["so khach", "luot khach", "so luot khach", "so nguoi", "guest count", "guests", "pax"],
        exactAliases: ["khach", "guest"],
        note: "Không bắt buộc. Tổng số khách của dòng — lên báo cáo Lượt khách.",
      },
      {
        field: "gross_amount",
        label: "Doanh thu gross",
        required: true,
        type: "number",
        aliases: ["doanh thu gross", "gross amount", "gross revenue"],
      },
      {
        field: "discount_amount",
        label: "Giảm giá",
        required: false,
        type: "number",
        aliases: ["giam gia", "discount", "discount amount"],
      },
      {
        field: "vat_amount",
        label: "VAT",
        required: false,
        type: "number",
        aliases: ["vat", "vat amount", "thue vat"],
      },
      {
        // Cột này LUÔN là doanh thu (phụ thu dịch vụ), không phải chi phí. Nhãn cũ "Phí nền tảng"
        // làm khách tưởng đây là chỗ khai phí Grab/cà thẻ, mà khai vào đây thì phí bị cộng vào
        // doanh thu. Phí khai ở hai cột riêng bên dưới; alias cũ giữ lại cho file đã phát hành.
        field: "fee_amount",
        label: "SVC (phụ thu dịch vụ)",
        required: false,
        type: "number",
        aliases: ["svc", "phu thu dich vu", "phi dich vu", "service charge", "phi nen tang", "platform fee", "fee"],
        note: "Phụ thu dịch vụ — lên P&L thành dòng Doanh thu SVC. KHÔNG phải phí Grab/cà thẻ",
      },
      {
        field: "card_fee_amount",
        label: "Phí cà thẻ",
        required: false,
        type: "number",
        aliases: ["phi ca the", "phi quet the", "phi the", "card fee"],
        note: "Phí máy POS/ngân hàng giữ lại — vào chi phí, tiền về giảm đúng số này. Để trống nếu phí chỉ lộ ra khi đối chiếu sao kê",
      },
      {
        field: "app_fee_amount",
        label: "Phí bán hàng qua app",
        required: false,
        type: "number",
        aliases: ["phi ban hang qua app", "phi app", "phi grab", "phi san", "hoa hong app", "chiet khau app", "app fee", "commission"],
        note: "Hoa hồng Grab/ShopeeFood/Be giữ lại — vào chi phí, tiền về giảm đúng số này",
      },
      {
        field: "net_amount",
        label: "Doanh thu net",
        required: true,
        type: "number",
        aliases: ["doanh thu net", "net amount", "net revenue"],
      },
      {
        field: "external_ref",
        label: "Mã tham chiếu POS",
        required: false,
        type: "text",
        aliases: ["ma tham chieu pos", "external ref", "pos ref", "reference"],
      },
      {
        // Cột tự do: hệ thống chỉ lưu lại nguyên văn để người soát đánh dấu, không tính toán gì.
        field: "note",
        label: "Ghi chú",
        required: false,
        type: "text",
        aliases: ["ghi chu", "note", "notes", "dien giai", "remark", "ghi chu them"],
        note: "Ghi chú tự do trên từng dòng, sửa lại được ở tab Sổ doanh thu",
      },
      { field: "product_code", label: "Ma mon POS", required: false, type: "text", aliases: ["ma mon pos", "ma mon", "product code", "item code"] },
      { field: "product_quantity", label: "So luong ban", required: false, type: "number", aliases: ["so luong ban", "quantity sold", "qty", "product quantity"] },
      { field: "combo_code", label: "Ma combo", required: false, type: "text", aliases: ["ma combo", "combo", "thuoc combo", "ma combo cha", "combo code", "parent code"], note: "Món con của combo: ghi mã combo; file có dòng combo cùng ngày thì rã theo món con, giá vốn về combo" },
      { field: "warehouse_code", label: "Kho xuat", required: false, type: "text", aliases: ["kho xuat", "kho", "warehouse", "warehouse code"] },
    ],
  },
  {
    code: "REVENUE_POS_RAW_V1",
    importType: "REVENUE_POS",
    name: "Doanh thu POS (file thô từ máy bán hàng)",
    description: "Mỗi dòng một món trong hoá đơn. Hệ thống tự gộp theo ngày, hình thức bán, nguồn tiền và mã hàng; dòng có Mã hàng + Số lượng chờ nút Rã nguyên liệu bên Kho định lượng để sinh phiếu xuất bán. Cột Tổng tiền là số tiền khách trả, lên báo cáo Tiền về đủ chưa.",
    preferredSheetNames: ["Import doanh thu", "Doanh thu", "Chi tiet doanh thu"],
    // Mỗi món là một dòng nên phải gộp lại; nếu không, các dòng cùng ngày và cùng nguồn tiền
    // sẽ trùng mã tham chiếu và bị báo lỗi hàng loạt. Có mã hàng thì gộp thêm theo mã hàng
    // để giữ số lượng bán từng món cho bước rã định lượng.
    aggregate: {
      // sale_hour: file có giờ trong cột Thời gian thì gộp theo từng GIỜ để rã nguyên liệu đúng
      // tới giờ chốt kiểm kê; file chỉ có ngày thì sale_hour trống và gộp y như trước.
      // combo_code: món con của combo (không rã) không được gộp chung với cùng món bán lẻ (có rã).
      // sale_minute: đúng phút trên file (lib/import-parser, từ 23/11/2026) — ca chia theo phút.
      by: ["sale_date", "sale_hour", "sale_minute", "branch_code", "channel", "revenue_source", "payment_method", "product_code", "combo_code"],
      // guest_count / order_count: đã chia về một dòng mỗi hoá đơn trước khi gộp
      // (lib/revenue-guest-count.ts), cộng dồn là ra lượt khách / số hoá đơn của ô.
      sum: ["gross_amount", "discount_amount", "fee_amount", "card_fee_amount", "app_fee_amount", "vat_amount", "net_amount", "product_quantity", "guest_count", "order_count"],
    },
    // Bố cục cột theo file "Theo dõi nguồn tiền" chị Bình chốt (meeting 22/08/2026), sheet
    // Import doanh thu: Cửa hàng, Mã hàng, Tên hàng, ..., PTTT, Nguồn, ..., Thời gian, Số lượng,
    // Đơn vị tính, Giá, Giá bán, Thành tiền, ..., Tổng tiền, Loại nguồn tiền, Năm, Tháng, Ngày.
    // Bẫy cột trùng tên phải né bằng thứ tự ưu tiên khớp-khít-trước:
    //  - "Ngày" trong file mới chỉ là SỐ NGÀY trong tháng (1-31); ngày bán thật nằm ở "Thời gian".
    //  - "VAT %" là phần trăm; tiền thuế thật nằm ở "Thuế" (né cả "Thuế khấu trừ").
    //  - "Tổng tiền" phải khớp khít, né "Tổng tiền (không bao gồm VAT)" và "(bao gồm hoa hồng)".
    // File thô đợt trước (Zalo 18/08/2026: Ngày, Nguồn tiền, Doanh thu, Tổng doanh thu...) vẫn
    // đọc được nhờ giữ nguyên các alias cũ.
    fields: [
      {
        field: "sale_date",
        label: "Thời gian",
        required: true,
        type: "date",
        aliases: ["thoi gian", "ngay", "ngay ban", "sale date", "business date"],
        note: "Ngày bán hàng trên máy POS (dd/mm/yyyy, có thể kèm giờ: dd/mm/yyyy hh:mm)",
      },
      {
        field: "sale_hour",
        label: "Giờ bán",
        required: false,
        requiredColumn: true,
        type: "hour",
        aliases: ["gio ban", "gio", "gio hoa don", "gio thanh toan", "sale hour", "sale time"],
        note: "Bắt buộc có cột. Cột Thời gian có kèm giờ (31/08/2026 10:23) thì hệ thống tự đọc giờ, hoặc khai cột Giờ riêng. Có giờ thì rã nguyên liệu được tới đúng giờ chốt kiểm kê.",
      },
      {
        field: "branch_code",
        label: "Cửa hàng",
        required: true,
        type: "text",
        aliases: ["chi nhanh", "branch", "store"],
        note: "Mã hoặc tên cửa hàng (NME, ASA...)",
      },
      {
        field: "product_code",
        label: "Mã hàng",
        required: true,
        type: "text",
        aliases: ["ma hang", "ma mon", "ma mon pos", "ma mat hang", "ma san pham", "product code", "item code"],
        note: "Mã món bán ra — dòng có mã hàng + số lượng (nhóm Đồ ăn / Đồ uống) sẽ chờ Rã nguyên liệu bên Kho định lượng; mã chưa có trong danh mục thì hệ thống tự tạo thành phẩm theo Tên hàng và Đơn vị tính",
      },
      {
        field: "product_name",
        label: "Tên hàng",
        required: true,
        type: "text",
        aliases: ["ten hang", "ten mon", "ten mat hang", "product name", "item name"],
        note: "Tên món — dùng khi hệ thống tự tạo mặt hàng thành phẩm mới",
      },
      {
        field: "combo_code",
        label: "Mã combo",
        required: false,
        type: "text",
        aliases: ["ma combo", "combo", "thuoc combo", "ma combo cha", "combo code", "parent code"],
        note: "Dòng món con của combo: ghi đúng mã combo vào đây. File có dòng combo cùng ngày thì rã theo món con thực bán, giá vốn cộng về combo; không có dòng combo (hoặc ghi \"-\") thì dòng này KHÔNG rã. Dòng combo hoặc món bán lẻ để trống.",
      },
      {
        field: "product_quantity",
        label: "Số lượng",
        required: true,
        type: "number",
        aliases: ["so luong", "so luong ban", "sl ban", "quantity", "qty"],
        note: "Số lượng bán — là số lượng cần rã định lượng (xuất bán)",
      },
      {
        field: "unit",
        label: "Đơn vị tính",
        required: true,
        type: "text",
        aliases: ["don vi tinh", "dvt", "unit"],
        note: "Bắt buộc, ghi MÃ ĐVT đã setup ở Danh mục mặt hàng (PHAN, LY, CHAI...) — phải khớp ĐVT của mã hàng; mã hàng mới thì dùng làm ĐVT khi hệ thống tự tạo mặt hàng",
      },
      {
        field: "guest_count",
        label: "Số khách",
        required: false,
        requiredColumn: true,
        type: "integer",
        aliases: ["so khach", "luot khach", "so luot khach", "so nguoi", "guest count", "guests", "pax"],
        exactAliases: ["khach", "guest"],
        note: "Không bắt buộc. Số khách của hoá đơn — lên báo cáo Lượt khách (Báo cáo & BI > DT theo ca & món). Ghi lặp trên mọi dòng món của hoá đơn cũng được: hệ thống nhận hoá đơn theo Ngày + cột Số hoá đơn (không có cột Số hoá đơn thì theo cột Ghi chú) và chỉ lấy số khách ở DÒNG ĐẦU TIÊN của mỗi hoá đơn.",
      },
      {
        field: "bill_code",
        label: "Số hoá đơn",
        required: false,
        type: "text",
        // Viết có chữ "đ": normalizeHeader bỏ hẳn "đ" ("Hóa đơn" -> "hoa on"), alias "hoa don" không bao giờ khớp.
        aliases: ["mã hoá đơn", "số bill", "mã bill", "số đơn hàng", "mã đơn hàng", "bill no", "invoice no", "order no", "order id"],
        exactAliases: ["hoá đơn", "bill"],
        note: "Không bắt buộc. Có cột này thì hệ thống đếm được số hoá đơn và mỗi hoá đơn chỉ tính số khách một lần. Không có cột này mà có Số khách thì cột Ghi chú được hiểu là số hoá đơn.",
      },
      {
        field: "channel",
        label: "Hình thức bán",
        required: true,
        type: "text",
        aliases: ["hinh thuc ban", "hinh thuc", "nguon", "kenh ban", "kenh", "channel"],
        note: "Bắt buộc, ghi MÃ Hạng mục P&L nhóm Nguồn doanh thu (PNL_DT_TAICHO, PNL_DT_GRAB, PNL_DT_MANGVE...) — không nhận tên Tại chỗ / Grab",
      },
      {
        field: "revenue_source",
        label: "Nhóm doanh thu",
        required: true,
        type: "text",
        aliases: ["nhom doanh thu", "nhom dt", "loai mon", "revenue group", "revenue source"],
        note: "Bắt buộc, ghi MÃ Nhóm hạng mục P&L nhóm Nguồn doanh thu đã setup: REV_BEP (DT Bếp), REV_BAR (DT Bar), REV_COMBO (DT Combo), REV_PHU (DT Phụ thu) — không nhận chữ ĐỒ ĂN / ĐỒ UỐNG",
      },
      {
        // Trên file của khách, cột này ghi MÃ hoặc TÊN nguồn tiền trong danh mục
        // (FDSGRABFOOD hoặc "FDS - Chuyển Khoản Vietinbank") — báo cáo Tiền về đủ chưa
        // khớp được cả hai vì matcher chuẩn hóa cả tên lẫn mã.
        field: "payment_method",
        label: "Nguồn tiền",
        required: true,
        type: "text",
        aliases: ["nguon tien", "ma nguon tien", "pttt", "phuong thuc thanh toan", "phuong thuc", "payment method"],
        note: "Mã hoặc tên nguồn tiền trong danh mục (cột PTTT của file POS)",
      },
      {
        field: "gross_amount",
        label: "Doanh thu",
        required: false,
        requiredColumn: true,
        type: "number",
        aliases: ["doanh thu", "thanh tien", "doanh thu truoc thue"],
        note: "Doanh thu chưa gồm phí và thuế (cột Thành tiền của file POS). Doanh thu − Giảm giá lên P&L theo nhóm doanh thu (bếp / bar / phụ thu)",
      },
      {
        field: "discount_amount",
        label: "Giảm giá",
        required: false,
        requiredColumn: true,
        type: "number",
        aliases: ["giam gia", "discount"],
        note: "Tiền giảm giá trên dòng",
      },
      {
        field: "fee_amount",
        label: "SVC",
        required: false,
        requiredColumn: true,
        type: "number",
        aliases: ["svc", "phi dich vu", "phi phuc vu", "service charge"],
        note: "Phí dịch vụ — lên P&L thành dòng Doanh thu SVC (là doanh thu, không phải chi phí)",
      },
      {
        field: "card_fee_amount",
        label: "Phí cà thẻ",
        required: false,
        requiredColumn: true,
        type: "number",
        aliases: ["phi ca the", "phi quet the", "phi the", "card fee"],
        note: "Phí máy POS/ngân hàng giữ lại trên dòng này — vào chi phí, tiền về giảm đúng số này",
      },
      {
        field: "app_fee_amount",
        label: "Phí bán hàng qua app",
        required: false,
        requiredColumn: true,
        type: "number",
        aliases: ["phi ban hang qua app", "phi app", "phi grab", "phi san", "hoa hong app", "chiet khau app", "app fee", "commission"],
        note: "Hoa hồng Grab/ShopeeFood/Be giữ lại trên dòng này — vào chi phí, tiền về giảm đúng số này",
      },
      {
        field: "vat_amount",
        label: "Thuế",
        required: false,
        requiredColumn: true,
        type: "number",
        aliases: ["thue gtgt", "thue vat", "tien thue", "vat"],
        note: "Tiền thuế GTGT (cột Thuế, không phải cột VAT %) — lên P&L thành dòng Doanh thu thuế GTGT",
      },
      {
        // "Tổng tiền" = số tiền khách thực trả cho dòng đó, và là số lên báo cáo
        // "Tiền về đủ chưa" cột Doanh thu trong ngày để so với tiền về tài khoản.
        field: "net_amount",
        label: "Tổng tiền",
        required: true,
        type: "number",
        aliases: ["tong tien", "tong doanh thu", "tong cong"],
        note: "Số tiền khách trả. Số này lên báo cáo Tiền về đủ chưa",
      },
      {
        // Cột tự do: hệ thống chỉ lưu lại nguyên văn để người soát đánh dấu, không tính toán gì.
        field: "note",
        label: "Ghi chú",
        required: false,
        requiredColumn: true,
        type: "text",
        aliases: ["ghi chu", "note", "notes", "dien giai", "remark", "ghi chu them"],
        note: "Ghi chú tự do trên từng dòng, sửa lại được ở tab Sổ doanh thu",
      },
    ],
  },
  {
    code: "PAYROLL_STANDARD_V1",
    importType: "PAYROLL",
    name: "Bảng lương chuẩn",
    description: "Template lương theo kỳ, nhân viên, chi nhánh và các khoản thu nhập/khấu trừ.",
    fields: [
      { field: "period", label: "Kỳ lương", required: true, type: "text", aliases: ["ky luong", "ky", "period", "payroll period"] },
      { field: "employee_code", label: "Mã nhân viên", required: true, type: "text", aliases: ["ma nhan vien", "ma nv", "employee code", "staff code"] },
      { field: "employee_name", label: "Tên nhân viên", required: true, type: "text", aliases: ["ten nhan vien", "ho ten", "employee name", "staff name"] },
      { field: "branch_code", label: "Cửa hàng", required: true, type: "text", aliases: ["chi nhanh", "branch", "store"] },
      { field: "department_code", label: "Phòng ban", required: true, type: "text", aliases: ["phong ban", "bo phan", "department"] },
      { field: "base_salary", label: "Lương cơ bản", required: true, type: "number", aliases: ["luong co ban", "base salary", "basic salary"] },
      { field: "allowance_amount", label: "Phụ cấp", required: false, type: "number", aliases: ["phu cap", "allowance"] },
      { field: "bonus_amount", label: "Thưởng", required: false, type: "number", aliases: ["thuong", "bonus"] },
      { field: "insurance_amount", label: "Bảo hiểm", required: false, type: "number", aliases: ["bao hiem", "insurance"] },
      { field: "tax_amount", label: "Thuế TNCN", required: false, type: "number", aliases: ["thue tncn", "thue", "personal income tax", "tax"] },
      { field: "deduction_amount", label: "Khấu trừ khác", required: false, type: "number", aliases: ["khau tru khac", "khau tru", "deduction"] },
      { field: "net_amount", label: "Thực nhận", required: true, type: "number", aliases: ["thuc nhan", "net amount", "net salary"] },
      { field: "external_ref", label: "Mã tham chiếu", required: false, type: "text", aliases: ["ma tham chieu", "reference", "external ref"] },
    ],
  },
  {
    code: "PAYROLL_DEPARTMENT_V1",
    importType: "PAYROLL",
    name: "Bảng lương theo bộ phận",
    description: "Template lương gom theo cửa hàng và bộ phận (không khai từng nhân viên): TỔNG CHI PHÍ CÔNG TY lên chi phí nhân sự, LƯƠNG THỰC NHẬN thành công nợ phải trả người lao động, hai cột bảo hiểm thành công nợ phải trả cơ quan BHXH.",
    fields: [
      { field: "period", label: "Kỳ lương", required: true, type: "text", aliases: ["ky luong", "ky", "period", "payroll period"] },
      { field: "branch_code", label: "Cửa hàng", required: true, type: "text", aliases: ["chi nhanh", "branch", "store"] },
      { field: "department_code", label: "Phòng ban", required: true, type: "text", aliases: ["phong ban", "bo phan", "department"] },
      // Số lẻ được (khách 28/09/2026): một người làm chia đôi hai bộ phận ghi 0,5 mỗi bên — lấy 2 chữ số thập phân.
      { field: "headcount", label: "Số lượng nhân sự", required: false, type: "number", aliases: ["so luong nhan su", "so nhan su", "so luong nhan vien", "headcount"], note: "Nhận số lẻ tới 2 chữ số thập phân (nhân sự làm chia đôi hai bộ phận ghi 0,5)" },
      {
        field: "monthly_salary",
        label: "TỔNG LƯƠNG/THÁNG",
        required: false,
        type: "number",
        aliases: ["tong luong/thang", "tong luong thang", "luong co ban", "tong luong"],
        note: "Lương tháng theo hợp đồng, chỉ để tham chiếu — KHÔNG cộng vào TỔNG CHI PHÍ CÔNG TY",
      },
      { field: "hourly_salary", label: "TỔNG LƯƠNG THEO GIỜ CÔNG", required: false, type: "number", aliases: ["tong luong theo gio cong", "luong theo gio cong", "luong gio cong"] },
      { field: "meal_allowance", label: "Phụ cấp tiền cơm", required: false, type: "number", aliases: ["phu cap tien com", "tien com", "phu cap com"] },
      { field: "parking_allowance", label: "Phụ cấp gửi xe", required: false, type: "number", aliases: ["phu cap gui xe", "gui xe", "phu cap xe"] },
      { field: "svc_amount", label: "SVC", required: false, type: "number", aliases: ["svc", "phu thu svc"] },
      { field: "kpi_amount", label: "KPI", required: false, type: "number", aliases: ["kpi", "thuong kpi"] },
      { field: "other_allowance", label: "Phụ cấp khác", required: false, type: "number", aliases: ["phu cap khac", "phu cap con lai"] },
      {
        field: "company_insurance",
        label: "Bảo hiểm (công ty chịu)",
        required: false,
        type: "number",
        aliases: ["bao hiem (cong ty chiu)", "bao hiem cong ty chiu", "bao hiem cty chiu", "bao hiem cong ty", "bao hiem"],
        note: "Phần bảo hiểm công ty đóng: CÓ cộng vào TỔNG CHI PHÍ CÔNG TY",
      },
      {
        field: "mandatory_insurance",
        label: "Bảo hiểm bắt buộc",
        required: false,
        type: "number",
        aliases: ["bao hiem bat buoc", "bhbb", "bao hiem nguoi lao dong", "bao hiem nld", "bao hiem nhan vien"],
        note: "Phần bảo hiểm trừ vào lương người lao động: KHÔNG cộng vào TỔNG CHI PHÍ CÔNG TY, nhưng cộng với cột bên trái thành khoản phải trả cơ quan BHXH",
      },
      {
        field: "total_company_cost",
        label: "TỔNG CHI PHÍ CÔNG TY",
        required: true,
        type: "number",
        aliases: ["tong chi phi cong ty", "tong chi phi cty", "tong chi phi"],
        note: "Đây là số lên chi phí nhân sự trên P&L — lấy đúng số trong file (gồm Bảo hiểm công ty chịu, KHÔNG gồm Bảo hiểm bắt buộc)",
      },
      {
        field: "net_amount",
        label: "LƯƠNG THỰC NHẬN (VNĐ)",
        required: true,
        type: "number",
        aliases: ["luong thuc nhan (vnd)", "luong thuc nhan", "thuc nhan", "net amount"],
        note: "Tiền thực đưa người lao động, thành công nợ phải trả cho bộ phận này. Khai theo đúng số trong bảng lương — KHÔNG bắt buộc liên hệ gì với TỔNG CHI PHÍ CÔNG TY (thực nhận có thể gồm cả truy lĩnh kỳ trước, tạm ứng hoàn lại...)",
      },
      { field: "external_ref", label: "Mã tham chiếu", required: false, type: "text", aliases: ["ma tham chieu", "reference", "external ref"] },
    ],
  },
  {
    code: "OPENING_BALANCE_STANDARD_V1",
    importType: "OPENING_BALANCE",
    name: "Số dư đầu kỳ chuẩn",
    description: "Template số dư đầu kỳ dùng để đối chiếu với các nguồn quỹ, công nợ, tồn kho.",
    fields: [
      { field: "period", label: "Kỳ", required: true, type: "text", aliases: ["ky", "period", "ky ke toan"] },
      {
        field: "branch_code",
        label: "Cửa hàng",
        required: true,
        type: "text",
        aliases: ["chi nhanh", "branch", "branch code"],
      },
      {
        field: "balance_type",
        label: "Loại số dư",
        required: true,
        type: "text",
        aliases: ["loai so du", "balance type", "loai"],
      },
      {
        field: "object_code",
        label: "Mã đối tượng",
        required: false,
        type: "text",
        aliases: ["ma doi tuong", "object code", "doi tuong"],
      },
      {
        field: "object_name",
        label: "Tên đối tượng",
        required: false,
        type: "text",
        aliases: ["ten doi tuong", "object name"],
      },
      {
        field: "money_source_code",
        label: "Nguồn tiền",
        required: false,
        type: "text",
        aliases: ["nguon tien", "money source", "money source code"],
      },
      { field: "warehouse_code", label: "Kho", required: false, type: "text", aliases: ["kho", "warehouse", "warehouse code"] },
      { field: "department_code", label: "Phòng ban", required: false, type: "text", aliases: ["phong ban", "department", "department code"] },
      { field: "quantity", label: "Số lượng", required: false, type: "number", aliases: ["so luong", "quantity", "qty"] },
      { field: "unit_cost", label: "Đơn giá", required: false, type: "number", aliases: ["don gia", "unit cost", "unit_cost"], note: "Chỉ cho Tồn kho (INVENTORY). Tài sản/CCDC đang phân bổ dở dùng mẫu \"CCDC đầu kỳ\" — không cần đơn giá." },
      { field: "allocation_months", label: "Số kỳ phân bổ", required: false, type: "number", aliases: ["so ky phan bo", "so thang phan bo"] },
      { field: "allocation_start_period", label: "Kỳ bắt đầu phân bổ", required: false, type: "text", aliases: ["ky bat dau phan bo", "bat dau phan bo"] },
      // Khai hạng mục P&L ngay trên file: khoản phân bổ sinh ra khi commit mang luôn mã này,
      // khỏi phải mở tab Trích trước gán lại từng khoản sau khi import.
      { field: "pnl_item_code", label: "Hạng mục P&L", required: false, type: "text", aliases: ["hang muc p&l", "hang muc pnl", "ma hang muc p&l", "pnl item", "pnl item code"] },
      { field: "amount", label: "Số tiền", required: true, type: "number", aliases: ["so tien", "amount"], note: "Số dư tại kỳ: tiền quỹ/ngân hàng/ví, số còn nợ, tiền cọc, giá trị tồn kho, chi phí trả trước CÒN LẠI; Tài sản/CCDC = giá trị CÒN LẠI chưa phân bổ." },
      // Chỉ cho loại ASSET đang phân bổ dở; Số tiền khi đó là GIÁ TRỊ CÒN LẠI.
      { field: "original_cost", label: "Nguyên giá ban đầu", required: false, type: "number", aliases: ["nguyen gia", "nguyen gia ban dau", "tong gia tri"] },
      { field: "depreciated_periods", label: "Số kỳ đã phân bổ", required: false, type: "number", aliases: ["so ky da phan bo", "so ky da pb"] },
      { field: "depreciated_amount", label: "Giá trị đã phân bổ", required: false, type: "number", aliases: ["gia tri da phan bo", "gia tri da pb"] },
      { field: "note", label: "Ghi chú", required: false, type: "text", aliases: ["ghi chu", "note"] },
    ],
  },
  {
    /**
     * Danh sách tài sản / CCDC đầu kỳ ĐANG PHÂN BỔ DỞ, đúng bố cục file khách tự theo dõi
     * ("Khai báo công cụ dụng cụ đầu kỳ", 26/09/2026). Không có cột Loại số dư — mọi dòng là
     * ASSET. Hệ thống chỉ phân bổ tiếp phần còn lại, chia đều cho số kỳ còn lại.
     */
    code: "OPENING_ASSET_TOOL_V1",
    importType: "OPENING_BALANCE",
    name: "Tài sản / CCDC đầu kỳ (đang phân bổ dở)",
    description: "Khai CCDC/tài sản đã phân bổ một phần trước khi lên hệ thống: nguyên giá ban đầu, số kỳ và giá trị đã phân bổ, giá trị và số kỳ còn lại.",
    fields: [
      { field: "period", label: "Kỳ", required: true, type: "text", aliases: ["ky", "period", "ky ke toan", "ky so du"], note: "Kỳ số dư đầu kỳ, dạng YYYY-MM (vd. 2026-08)." },
      { field: "branch_code", label: "Cửa hàng", required: true, type: "text", aliases: ["chi nhanh", "branch", "branch code"] },
      { field: "object_code", label: "Mã CCDC", required: true, type: "text", aliases: ["ma ccdc", "ma tai san", "ma doi tuong", "ma"] },
      { field: "object_name", label: "Tên CCDC", required: true, type: "text", aliases: ["ten ccdc", "ten tai san", "ten doi tuong", "ten"] },
      { field: "asset_group", label: "Nhóm tài sản", required: false, type: "text", aliases: ["nhom tai san", "nhom ccdc", "asset group"], note: "Mã nhóm tài sản (danh mục Nhóm tài sản). Bỏ trống = nhóm CCDC đầu tiên." },
      { field: "quantity", label: "Số lượng", required: true, type: "number", aliases: ["so luong", "sl", "quantity"] },
      // Không có cột Đơn giá (chị Bình 26/09/2026): phân bổ luôn ra số lẻ, số chuẩn là Tổng giá
      // trị và Giá trị còn lại; đơn giá lẻ nhân ngược chỉ đẻ thêm lệch làm tròn.
      { field: "original_cost", label: "Tổng giá trị", required: true, type: "number", aliases: ["tong gia tri", "nguyen gia", "nguyen gia ban dau", "thanh tien"], note: "Nguyên giá ban đầu của cả dòng (tất cả số lượng)." },
      { field: "allocation_per_period", label: "Giá trị phân bổ/kỳ", required: false, type: "number", aliases: ["gia tri phan bo/ky", "gia tri phan bo ky", "phan bo/ky", "phan bo moi ky"], note: "Chỉ để đối chiếu. Hệ thống phân bổ tiếp = Giá trị còn lại ÷ Số kỳ PB còn lại." },
      { field: "allocation_months", label: "Tổng số kỳ phân bổ", required: true, type: "number", aliases: ["tong so ky phan bo", "tong so ky pb", "so ky phan bo"] },
      { field: "depreciated_periods", label: "Số kỳ đã PB", required: false, type: "number", aliases: ["so ky da pb", "so ky da phan bo"], note: "Bỏ trống thì lấy Tổng số kỳ − Số kỳ PB còn lại." },
      { field: "remaining_periods", label: "Số kỳ PB còn lại", required: true, type: "number", aliases: ["so ky pb con lai", "so ky con lai", "so ky phan bo con lai"] },
      { field: "depreciated_amount", label: "Giá trị đã PB", required: true, type: "number", aliases: ["gia tri da pb", "gia tri da phan bo", "da phan bo"] },
      { field: "amount", label: "Giá trị phân bổ còn lại", required: true, type: "number", aliases: ["gia tri phan bo con lai", "gia tri con lai", "con lai", "gia tri con lai chua phan bo"], note: "Giá trị CHƯA phân bổ tại kỳ số dư = Tổng giá trị − Giá trị đã PB. Đây là số dư đầu kỳ, hệ thống phân bổ tiếp đúng số này chia đều cho Số kỳ PB còn lại." },
      { field: "department_code", label: "Bộ phận", required: false, type: "text", aliases: ["bo phan", "phong ban", "department"] },
      { field: "warehouse_code", label: "Kho", required: false, type: "text", aliases: ["kho", "vi tri", "warehouse"] },
      { field: "allocation_start_period", label: "Kỳ bắt đầu PB tiếp", required: false, type: "text", aliases: ["ky bat dau pb tiep", "ky bat dau phan bo", "ky bat dau"], note: "Kỳ hệ thống trích kỳ phân bổ kế tiếp. Bỏ trống = đúng Kỳ số dư." },
      // Ba cột tra nguồn gốc (khách 20/10/2026): chỉ để lưu vết, không đổi cách phân bổ.
      { field: "purchase_date", label: "Ngày nhập", required: false, type: "date", aliases: ["ngay nhap", "ngay mua", "purchase date"], note: "Ngày mua/nhập CCDC. Bỏ trống = ngày đầu Kỳ số dư." },
      { field: "partner_code", label: "Mã đối tác", required: false, type: "text", aliases: ["ma doi tac", "ma ncc", "ma nha cung cap", "partner code", "supplier code"] },
      { field: "partner_name", label: "Tên đối tác", required: false, type: "text", aliases: ["ten doi tac", "ten ncc", "ten nha cung cap", "partner name", "supplier name"], note: "Bỏ trống mà có Mã đối tác thì lấy tên trong danh mục Đối tác." },
      { field: "note", label: "Ghi chú", required: false, type: "text", aliases: ["ghi chu", "note"] },
    ],
  },
  {
    code: "MASTER_DATA_STANDARD_V1",
    importType: "MASTER_DATA",
    name: "Danh mục hệ thống",
    description: "Import danh mục Đối tác (khách hàng/nhà cung cấp), Kho hàng, Nguồn tiền đồng loạt.",
    fields: [
      { field: "type", label: "Loại danh mục", required: true, type: "text", aliases: ["loai", "loai danh muc", "type"] },
      { field: "code", label: "Mã danh mục", required: true, type: "text", aliases: ["ma", "code", "ma danh muc", "ma doi tuong"] },
      { field: "name", label: "Tên danh mục", required: true, type: "text", aliases: ["ten", "name", "ten danh muc", "ten doi tuong"] },
      { field: "group", label: "Nhóm/Phân loại", required: false, type: "text", aliases: ["nhom", "loai nhom", "group"] },
      { field: "sub_group", label: "Nhóm kho", required: false, type: "text", aliases: ["nhom kho", "nhom kho tuong ung", "sub group"], note: "Chi dung cho INVENTORY_ITEM_GROUP: nhom kho (BEP/BAR/FOH...) khop cot group cua kho WAREHOUSE." },
      { field: "partner_group", label: "Nhóm đối tượng", required: false, type: "text", aliases: ["nhom doi tuong", "ben trong ben ngoai", "partner group"] },
      { field: "branch", label: "Cửa hàng", required: false, type: "text", aliases: ["chi nhanh", "branch", "branch code"] },
      // Chỉ có nghĩa với MONEY_SOURCE: các nguồn cùng tên tổng được Báo cáo nguồn tiền gộp một dòng.
      { field: "summary_source_name", label: "Nguồn tiền tổng", required: false, type: "text", aliases: ["nguon tien tong", "nguon tong", "ten nguon tong", "summary source", "summary source name"] },
      { field: "tax_code", label: "Mã số thuế", required: false, type: "text", aliases: ["mst", "ma so thue", "tax code"] },
      { field: "account_no", label: "Số tài khoản", required: false, type: "text", aliases: ["so tai khoan", "stk", "account number", "account no"] },
      { field: "contact_name", label: "Người liên hệ", required: false, type: "text", aliases: ["nguoi lien he", "lien he", "contact", "contact name"] },
      { field: "phone", label: "Điện thoại", required: false, type: "text", aliases: ["dien thoai", "sdt", "so dien thoai", "phone"] },
      { field: "email", label: "Email", required: false, type: "text", aliases: ["email", "thu dien tu"] },
      { field: "address", label: "Địa chỉ", required: false, type: "text", aliases: ["dia chi", "address", "dia chi giao hang", "dia chi nhan hang"] },
      { field: "note", label: "Ghi chú", required: false, type: "text", aliases: ["ghi chu", "note", "mo ta"] },
      { field: "status", label: "Trạng thái", required: false, type: "text", aliases: ["trang thai", "status"], note: "ACTIVE hoặc INACTIVE; bỏ trống = giữ nguyên" },
    ],
  },
  {
    code: "INVENTORY_ITEM_STANDARD_V1",
    importType: "INVENTORY_ITEM",
    name: "Danh mục mặt hàng",
    description: "Import danh mục mặt hàng. Loại chuẩn: RAW_MATERIAL, SEMI_FINISHED, FINISHED, GOODS (hàng hóa), PACKAGING, UNIFORM (đồng phục), TOOL hoặc ASSET.",
    fields: [
      { field: "purchase_unit", label: "DVT mua", required: false, type: "text", aliases: ["dvt mua", "don vi mua", "purchase unit"] },
      { field: "conversion_rate", label: "Ty le quy doi", required: false, type: "number", aliases: ["ty le quy doi", "he so quy doi", "conversion rate"] },
      { field: "conversion_note", label: "Ghi chu quy doi", required: false, type: "text", aliases: ["ghi chu quy doi", "conversion note"] },
      { field: "code", label: "Mã mặt hàng", required: true, type: "text", aliases: ["ma hang", "ma mat hang", "code", "item code"], exactAliases: ["mã"] },
      { field: "name", label: "Tên mặt hàng", required: true, type: "text", aliases: ["ten hang", "ten mat hang", "name", "item name"], exactAliases: ["tên"] },
      { field: "item_type", label: "Loại hàng", required: true, type: "text", aliases: ["loai hang", "loai mat hang", "item type"], exactAliases: ["loại"] },
      // Nhóm hàng hóa đứng TRƯỚC Phân nhóm: tiêu đề "Nhóm hàng hóa" khớp phần đầu với alias của
      // cột khác, ô nào duyệt trước thì giành cột (autoMapHeaders).
      { field: "goods_group", label: "Nhóm hàng hóa", required: false, type: "text", aliases: ["nhom hang hoa", "nhom hh", "nhom hang", "goods group"], note: "Ghi tự do (Thịt, Hải sản, Rau củ, Bia...) — lọc khi giải trình kiểm kê." },
      { field: "tax_item_code", label: "Mã hàng thuế", required: false, type: "text", aliases: ["ma hang thue", "ma hang hoa thue", "ma thue", "tax item code", "tax code"], note: "Mã dùng khi kê khai / đối chiếu hoá đơn thuế — ghi tự do, nhiều mặt hàng được trùng mã." },
      { field: "category", label: "Phân nhóm (kho)", required: false, type: "text", aliases: ["phan nhom", "nhom mat hang", "category", "item group"], note: "Mã Phân nhóm mặt hàng (đi theo kho / bộ phận) — khác Nhóm hàng hóa." },
      { field: "revenue_group", label: "Nhóm doanh thu", required: false, type: "text", aliases: ["nhom doanh thu", "nhom dt", "loai mon", "revenue group", "revenue source"], note: "Mã nhóm món (REV_FOOD, REV_DRINK, REV_SERVICE) hoặc chữ Đồ ăn / Đồ uống / Phụ thu / Khăn lạnh. Import doanh thu POS lấy cột này khi file POS không khai được Nhóm doanh thu." },
      { field: "unit", label: "Đơn vị tính", required: true, type: "text", aliases: ["dvt", "don vi tinh", "unit"], exactAliases: ["đơn vị"] },
      { field: "min_stock", label: "Tồn tối thiểu", required: false, type: "number", aliases: ["ton toi thieu", "min stock", "min_stock"] },
      { field: "requires_image", label: "Yêu cầu hình ảnh (1/0)", required: false, type: "integer", aliases: ["yeu cau hinh anh", "bat buoc hinh anh", "requires image"] },
      { field: "is_default_purchase", label: "ĐVT mua mặc định (1/0)", required: false, type: "integer", aliases: ["dvt mua mac dinh", "mac dinh mua", "default purchase"], note: "Khai nhiều ĐVT bằng cách lặp mã hàng trên nhiều dòng; đánh 1 cho ĐVT mua chính" },
      { field: "note", label: "Ghi chú", required: false, type: "text", aliases: ["ghi chu", "note", "mo ta"] },
      { field: "status", label: "Trạng thái", required: false, type: "text", aliases: ["trang thai", "status"], note: "ACTIVE hoặc INACTIVE; ô trống = giữ nguyên. Không có cột này thì mọi mã trong file được bật ACTIVE (mã đang Ngưng sẽ bật lại)." },
    ],
  },
  {
    // Khách yêu cầu 03/10/2026: danh mục đã có, chỉ thiếu vài cột (Nhóm hàng hóa, Nhóm doanh thu)
    // thì import BỔ SUNG — không bắt khai lại Tên/Loại/ĐVT, ô trống giữ nguyên, không tạo mã mới.
    // Tiêu đề NGẮN của file xuất từ Danh sách mặt hàng ("Mã", "Tên", "Loại", "Đơn vị"; "Yêu cầu ảnh" ghi chữ Bắt buộc/- nên KHÔNG tự nhận)
    // nhận qua exactAliases (khách 23/11/2026: xuất ra sửa rồi import lại báo "Không tìm thấy cột Mã").
    code: INVENTORY_ITEM_UPDATE_TEMPLATE,
    importType: "INVENTORY_ITEM",
    name: "Cập nhật bổ sung mặt hàng",
    description: "Chỉ cập nhật mã ĐÃ CÓ trong danh mục: cột nào có trong file và ô có giá trị thì ghi đè, ô trống giữ nguyên. Mã chưa có trong danh mục báo lỗi, không tạo mới (thêm mã mới dùng mẫu Danh mục mặt hàng).",
    fields: [
      { field: "code", label: "Mã mặt hàng", required: true, type: "text", aliases: ["ma hang", "ma mat hang", "code", "item code"], exactAliases: ["mã"] },
      { field: "name", label: "Tên mặt hàng", required: false, type: "text", aliases: ["ten hang", "ten mat hang", "name", "item name"], exactAliases: ["tên"], note: "Bỏ trống = giữ tên cũ" },
      { field: "goods_group", label: "Nhóm hàng hóa", required: false, type: "text", aliases: ["nhom hang hoa", "nhom hh", "nhom hang", "goods group"], note: "Ghi tự do (Thịt, Hải sản, Rau củ, Bia...)" },
      { field: "tax_item_code", label: "Mã hàng thuế", required: false, type: "text", aliases: ["ma hang thue", "ma hang hoa thue", "ma thue", "tax item code", "tax code"], note: "Mã dùng khi kê khai / đối chiếu hoá đơn thuế — ghi tự do, nhiều mặt hàng được trùng mã." },
      { field: "revenue_group", label: "Nhóm doanh thu", required: false, type: "text", aliases: ["nhom doanh thu", "nhom dt", "loai mon", "revenue group", "revenue source"], note: "Mã nhóm món (REV_FOOD, REV_DRINK, REV_SERVICE) hoặc chữ Đồ ăn / Đồ uống / Phụ thu / Khăn lạnh" },
      { field: "category", label: "Phân nhóm (kho)", required: false, type: "text", aliases: ["phan nhom", "nhom mat hang", "category", "item group"] },
      { field: "min_stock", label: "Tồn tối thiểu", required: false, type: "number", aliases: ["ton toi thieu", "min stock", "min_stock"] },
      { field: "requires_image", label: "Yêu cầu hình ảnh (1/0)", required: false, type: "integer", aliases: ["yeu cau hinh anh", "bat buoc hinh anh", "requires image"] },
      { field: "note", label: "Ghi chú", required: false, type: "text", aliases: ["ghi chu", "note", "mo ta"] },
      { field: "status", label: "Trạng thái", required: false, type: "text", aliases: ["trang thai", "status"], note: "ACTIVE hoặc INACTIVE; bỏ trống = giữ nguyên" },
    ],
  },
  {
    code: "INVENTORY_TRANSACTION_STANDARD_V1",
    importType: "INVENTORY_TRANSACTION",
    name: "Nhap / Xuat kho",
    description: "Import giao dich nhap kho (NHAP_MUA, NHAP_KHAC), xuat kho (XUAT_HUY, XUAT_TEST_MON, XUAT_KHAC) va dieu chuyen kho (DIEU_CHUYEN) theo DVT quy doi.",
    fields: [
      { field: "transaction_date", label: "Ngay", required: true, type: "date", aliases: ["ngay", "ngay giao dich", "transaction date", "date"] },
      // Giờ phiếu (khách 20/10/2026: ASA chốt kiểm kê giữa ngày, vd 15h, rồi vẫn bán + nhập tiếp).
      { field: "transaction_time", label: "Gio", required: false, type: "time", aliases: ["gio", "gio giao dich", "gio nhap", "gio xuat", "time"], note: "Gio phieu (vd 15:30) de he thong tach truoc / sau gio chot kiem ke. De trong thi doc gio trong o Ngay (31/08/2026 15:30); khong co gio = 07:00 sang (tinh TRUOC gio chot)." },
      { field: "transaction_type", label: "Loai giao dich", required: true, type: "text", aliases: ["loai giao dich", "loai nhap xuat", "transaction type"], note: "NHAP_MUA, NHAP_KHAC, XUAT_HUY, XUAT_TEST_MON, XUAT_KHAC, DIEU_CHUYEN. Nhap che bien/kiem ke/xuat ban do he thong tu sinh." },
      { field: "waste_type", label: "Loai huy", required: false, type: "text", aliases: ["loai huy", "ly do huy", "waste type"], note: "Chi dung cho XUAT_HUY: HET_HAN_SU_DUNG hoac KHONG_DAM_BAO_CHAT_LUONG." },
      { field: "pnl_item_code", label: "Hang muc P&L", required: false, type: "text", aliases: ["hang muc p&l", "hang muc pl", "hang muc pnl", "ma hang muc", "pnl item"], note: "BAT BUOC voi XUAT_KHAC: ma hang muc P&L (danh muc Hang muc P&L). Xuat khac khong vao gia von ma len thang hang muc nay. Loai khac de trong." },
      { field: "branch_code", label: "Cua hang", required: true, type: "text", aliases: ["cua hang", "chi nhanh", "branch", "store"] },
      { field: "warehouse_code", label: "Kho xuat / nhap", required: true, type: "text", aliases: ["kho", "kho xuat", "kho nhap", "warehouse", "warehouse code"] },
      { field: "to_warehouse_code", label: "Kho nhan", required: false, type: "text", aliases: ["kho nhan", "kho den", "to warehouse", "destination warehouse"] },
      { field: "item_code", label: "Ma mat hang", required: true, type: "text", aliases: ["ma mat hang", "ma hang", "item code", "code"] },
      { field: "quantity", label: "So luong", required: true, type: "number", aliases: ["so luong", "quantity", "qty"] },
      { field: "unit_code", label: "DVT", required: true, type: "text", aliases: ["dvt", "don vi tinh", "unit", "unit code"] },
      { field: "unit_cost", label: "Don gia", required: false, type: "number", aliases: ["don gia", "unit cost", "price"], note: "De trong hoac 0 cung duoc (hang khuyen mai, tang kem): dong do nhan theo gia binh quan dang co cua kho." },
      { field: "vat_rate", label: "Thue suat GTGT", required: false, type: "text", aliases: ["thue suat gtgt", "thue suat thue gtgt", "thue suat thue gia tri gia tang", "thue suat", "thue gtgt", "vat", "vat rate", "thue"], note: "KKKNT, 0%, 5%, 8% hoac 10%. KKKNT = khong ke khai nop thue (khac 0%: cung 0 dong thue nhung khac dong to khai). De trong = KKKNT (khong co thue). Chi dung cho phieu nhap." },
      { field: "amount_before_tax", label: "Thanh tien truoc thue", required: false, type: "number", aliases: ["thanh tien truoc thue", "thanh tien chua thue", "tien truoc thue", "amount before tax", "subtotal"], note: "= So luong x Don gia, lam tron toi dong. De trong thi he thong tu tinh; co khai thi he thong doi chieu, lech qua 1 dong la bao loi ngay o buoc xem truoc." },
      { field: "amount_after_tax", label: "Thanh tien sau thue", required: false, type: "number", aliases: ["thanh tien sau thue", "thanh tien co thue", "tien sau thue", "tong tien sau thue", "amount after tax", "total"], note: "= Thanh tien truoc thue x (1 + thue suat), lam tron toi dong. Day la so PHAI TRA NCC: cong no phai tra lay so nay, con gia von ton kho van lay so truoc thue. Khai theo SO TREN HOA DON: lech vai dong voi so tu tinh (NCC tron khac) thi he thong lay so cua ban; lech qua 1.000 d hoac 1% moi bao loi." },
      { field: "purchase_cost", label: "Chi phi mua hang", required: false, type: "number", aliases: ["chi phi mua hang", "cp mua hang", "chi phi van chuyen", "phi van chuyen", "purchase cost", "shipping cost"], note: "Chi dung cho NHAP_MUA: chi phi van chuyen, boc xep... cua CA PHIEU. Ghi MOT lan o mot dong bat ky cua phieu (cac dong cung phieu duoc cong lai). He thong phan bo vao gia nhap tung dong theo thanh tien truoc thue va cong vao cong no NCC." },
      { field: "reference_code", label: "So chung tu", required: false, type: "text", aliases: ["so chung tu", "ma chung tu", "reference", "external ref"], note: "Cac dong CUNG so chung tu + cung ngay + cung cua hang/kho gom thanh MOT phieu nhieu mat hang. De trong thi he thong gom theo cot Ghi chu; trong ca hai thi moi dong mot phieu." },
      { field: "partner_code", label: "NCC / Doi tuong", required: false, type: "text", aliases: ["ncc", "ma ncc", "doi tuong", "partner"], note: "Phieu NHAP_MUA co khai NCC se sinh mot khoan cong no phai tra cho NCC do, bang tong gia tri phieu. Tra tien roi thi phieu chi cung doi tac se can tru." },
      { field: "payment_due_date", label: "Han thanh toan", required: false, type: "date", aliases: ["han thanh toan", "ngay den han", "han tt", "payment due date", "due date"], note: "Chi dung cho NHAP_MUA co NCC: han cua khoan cong no phai tra. De trong = khong theo doi han." },
      { field: "note", label: "Ghi chu", required: false, type: "text", aliases: ["ghi chu", "note", "dien giai"], note: "Khong co so chung tu thi cac dong ghi chu GIONG HET NHAU (cung ngay, cung kho) gom thanh mot phieu." },
    ],
  },
  {
    code: "BOM_STANDARD_V1",
    importType: "BOM",
    name: "Dinh luong / BOM",
    description: "Import dinh luong thanh pham va ban thanh pham theo sheet Chi tiet: moi dong mot nguyen lieu, DVT co the la DVT quy doi.",
    fields: [
      { field: "group", label: "Nhom", required: false, type: "text", aliases: ["nhom", "group", "loai"], note: "FINISHED hoac SEMI_FINISHED. De trong thi lay theo loai cua ma san pham." },
      { field: "branch_code", label: "Cua hang", required: false, type: "text", aliases: ["cua hang", "chi nhanh", "ma cua hang", "branch", "branch code"], note: "Ma cua hang (NME, ASA...) hoac ten day du. Nhieu cua hang pha giong nhau thi khai chung mot o, ngan bang dau phay: \"NME,ASA\". DE TRONG = cong thuc dung chung cho moi cua hang; noi nao khai rieng thi dung ban rieng." },
      { field: "product_code", label: "Ma san pham", required: true, type: "text", aliases: ["ma san pham", "ma mon", "product code"] },
      { field: "product_name", label: "Ten san pham", required: true, type: "text", aliases: ["ten san pham", "ten mon", "product name"] },
      { field: "product_unit", label: "DVT san pham", required: false, type: "text", aliases: ["dvt", "dvt san pham", "don vi tinh san pham", "product unit"], note: "DVT cua me chuan bi (1kg, 400gr, lit sot...). De trong = DVT ton kho." },
      { field: "output_conversion_rate", label: "He so quy doi ve DVT ton kho", required: false, type: "number", aliases: ["he so quy doi ve dvt ton kho", "he so quy doi", "quy doi ton kho", "output conversion"], note: "1 me DVT san pham = bao nhieu DVT ton kho. De trong = 1." },
      { field: "selling_price", label: "Gia ban", required: false, type: "number", aliases: ["gia ban", "selling price", "price"], note: "Chi khai cho FINISHED. Ban thanh pham bo trong." },
      { field: "ingredient_code", label: "Ma nguyen lieu", required: true, type: "text", aliases: ["ma nguyen lieu", "ma hang", "ingredient code"] },
      { field: "ingredient_unit", label: "DVT nguyen lieu", required: false, type: "text", aliases: ["dvt nguyen lieu", "don vi nguyen lieu", "ingredient unit"], note: "DVT ton kho hoac DVT quy doi da khai o danh muc mat hang (vd CHAI830GR)." },
      { field: "ingredient_conversion_rate", label: "He so quy doi nguyen lieu", required: false, type: "number", aliases: ["he so quy doi nguyen lieu", "quy doi nguyen lieu", "ingredient conversion"], note: "So luong x he so = DVT ton kho. De trong thi tra theo DVT nguyen lieu da khai." },
      { field: "quantity", label: "So luong dinh muc", required: true, type: "number", aliases: ["so luong dinh muc", "dinh luong", "quantity"] },
      { field: "waste_rate", label: "Hao hut %", required: false, type: "number", aliases: ["hao hut", "hao hut %", "waste rate"] },
      { field: "effective_date", label: "Ngay ap dung", required: true, type: "date", aliases: ["ngay ap dung", "effective date", "date"], note: "Công thức áp dụng từ ngày này; cùng món có thể khai nhiều phiên bản với ngày khác nhau" },
      { field: "note", label: "Ghi chu", required: false, type: "text", aliases: ["ghi chu", "note"] },
    ],
  },
  {
    code: "STOCKTAKE_STANDARD_V1",
    importType: "STOCKTAKE",
    name: "Kiem ke kho",
    description: "Import ton thuc te theo cua hang, kho va ma hang.",
    fields: [
      { field: "stocktake_date", label: "Ngay kiem ke", required: true, type: "date", aliases: ["ngay kiem ke", "ngay", "date"] },
      { field: "branch_code", label: "Cua hang", required: true, type: "text", aliases: ["cua hang", "chi nhanh", "branch"] },
      { field: "warehouse_code", label: "Kho", required: true, type: "text", aliases: ["kho", "warehouse", "warehouse code"] },
      { field: "item_code", label: "Ma hang", required: true, type: "text", aliases: ["ma hang", "ma mat hang", "item code"] },
      { field: "item_name", label: "Ten hang", required: false, type: "text", aliases: ["ten hang", "ten mat hang", "item name"], note: "Để người đếm dễ dò; hệ thống nhận theo Mã hàng. Bỏ trống thì tự điền tên trong danh mục." },
      { field: "unit_code", label: "DVT", required: false, type: "text", aliases: ["dvt", "don vi tinh", "unit", "unit code"], note: "ĐVT của số đếm: ĐVT tồn kho hoặc ĐVT quy đổi đã khai ở danh mục mặt hàng (vd thùng). Bỏ trống = ĐVT tồn kho." },
      { field: "actual_quantity", label: "Ton thuc te", required: true, type: "number", aliases: ["ton thuc te", "actual quantity", "actual"], note: "Đếm theo cột DVT; hệ thống quy về ĐVT tồn kho khi so với sổ." },
      { field: "unit_cost", label: "Don gia", required: false, type: "number", aliases: ["don gia", "gia von", "unit cost"], note: "Giá theo cột DVT. Để trống thì phần thừa lấy giá vốn của kho; kho chưa có giá thì lấy giá mua gần nhất / giá kho khác. Chỉ bắt buộc khi mã chưa có giá ở kho nào" },
      { field: "reason", label: "Ly do", required: false, type: "text", aliases: ["ly do", "reason"] },
      { field: "code", label: "So phieu", required: false, type: "text", aliases: ["so phieu", "ma phieu", "code"], note: "Bỏ trống để hệ thống tự đánh số KK-YYMM-CH-#####" },
      { field: "note", label: "Ghi chu phieu", required: false, type: "text", aliases: ["ghi chu phieu", "ghi chu", "note"] },
    ],
  },
  {
    code: "PRODUCTION_STANDARD_V1",
    importType: "PRODUCTION",
    name: "Lenh che bien",
    description: "Import lenh che bien ban thanh pham theo BOM: he thong tu xuat nguyen lieu theo dinh luong (co hao hut) va nhap ban thanh pham voi gia von bang tong gia tri nguyen lieu.",
    preferredSheetNames: ["Che bien", "Lenh che bien", "Production"],
    fields: [
      { field: "production_date", label: "Ngay che bien", required: true, type: "date", aliases: ["ngay che bien", "ngay", "date"] },
      { field: "branch_code", label: "Cua hang", required: true, type: "text", aliases: ["cua hang", "chi nhanh", "branch"] },
      { field: "warehouse_code", label: "Kho xuat NVL", required: true, type: "text", aliases: ["kho xuat nvl", "kho xuat", "kho", "warehouse"] },
      { field: "to_warehouse_code", label: "Kho nhap BTP", required: false, type: "text", aliases: ["kho nhap btp", "kho nhap", "to warehouse"], note: "Bỏ trống = nhập lại chính kho xuất" },
      { field: "product_code", label: "Ma ban thanh pham", required: true, type: "text", aliases: ["ma ban thanh pham", "ma btp", "ma san pham", "product code"] },
      { field: "product_quantity", label: "So luong che bien", required: true, type: "number", aliases: ["so luong che bien", "so luong", "quantity"] },
      { field: "reference_code", label: "So chung tu", required: false, type: "text", aliases: ["so chung tu", "reference"], note: "Bỏ trống để hệ thống tự đánh số CB-YYMM-CH-#####" },
      { field: "note", label: "Ghi chu", required: false, type: "text", aliases: ["ghi chu", "note"] },
    ],
  },
  {
    code: "WASTE_STANDARD_V1",
    importType: "WASTE",
    name: "Huy hang theo dinh luong",
    description: "Import huy mon theo BOM: he thong tu xuat huy nguyen lieu theo dinh luong cua mon (co hao hut). Huy nguyen lieu le thi dung import Nhap/Xuat kho voi loai XUAT_HUY.",
    preferredSheetNames: ["Huy hang", "Huy mon", "Waste"],
    fields: [
      { field: "waste_date", label: "Ngay huy", required: true, type: "date", aliases: ["ngay huy", "ngay", "date"] },
      { field: "branch_code", label: "Cua hang", required: true, type: "text", aliases: ["cua hang", "chi nhanh", "branch"] },
      { field: "warehouse_code", label: "Kho", required: true, type: "text", aliases: ["kho", "warehouse"] },
      { field: "product_code", label: "Ma mon huy", required: true, type: "text", aliases: ["ma mon huy", "ma mon", "ma san pham", "product code"] },
      { field: "product_quantity", label: "So luong mon", required: true, type: "number", aliases: ["so luong mon", "so luong", "quantity"] },
      { field: "reason", label: "Ly do huy", required: true, type: "text", aliases: ["ly do huy", "ly do", "reason"] },
    ],
  },
  {
    code: "ASSET_STOCKTAKE_STANDARD_V1",
    importType: "ASSET_STOCKTAKE",
    name: "Kiem ke CCDC & Tai san",
    description: "Import ket qua kiem ke CCDC/Tai san: so dem thuc te va tinh trang tung ma tai san. Duyet xong he thong cap nhat so luong so sach theo so dem.",
    preferredSheetNames: ["Kiem ke tai san", "Kiem ke CCDC", "Asset stocktake"],
    fields: [
      { field: "stocktake_date", label: "Ngay kiem ke", required: true, type: "date", aliases: ["ngay kiem ke", "ngay", "date"] },
      { field: "branch_code", label: "Cua hang", required: true, type: "text", aliases: ["cua hang", "chi nhanh", "branch"] },
      { field: "asset_code", label: "Ma tai san", required: true, type: "text", aliases: ["ma tai san", "ma ccdc", "asset code"] },
      { field: "actual_quantity", label: "So dem thuc te", required: true, type: "number", aliases: ["so dem thuc te", "so thuc te", "actual quantity"] },
      { field: "condition", label: "Tinh trang", required: false, type: "text", aliases: ["tinh trang", "condition"], note: "Ví dụ: Tốt / Hỏng nhẹ / Chờ sửa" },
      { field: "note", label: "Ghi chu", required: false, type: "text", aliases: ["ghi chu", "note"] },
      { field: "image_url", label: "Link anh", required: false, type: "text", aliases: ["link anh", "anh", "hinh anh", "image", "image url"], note: "Link ảnh chụp lúc kiểm (tuỳ chọn). Chụp trực tiếp thì dùng màn Kiểm kê trên điện thoại." },
    ],
  },
  {
    code: "ASSET_STANDARD_V1",
    importType: "ASSET",
    name: "Tai san & CCDC",
    description: "Import ho so tai san/CCDC hang loat, sau do mo tung ho so de bo sung hinh anh/logo neu can.",
    preferredSheetNames: ["Tai san CCDC", "Tai san", "CCDC", "Asset"],
    fields: [
      { field: "asset_code", label: "Ma tai san", required: false, type: "text", aliases: ["ma tai san", "ma ccdc", "asset code", "code"] },
      { field: "asset_name", label: "Ten tai san", required: true, type: "text", aliases: ["ten tai san", "ten ccdc", "asset name", "name"] },
      { field: "branch_code", label: "Cua hang", required: true, type: "text", aliases: ["cua hang", "chi nhanh", "branch", "store"] },
      { field: "warehouse_code", label: "Kho/Vi tri", required: true, type: "text", aliases: ["kho", "vi tri", "location", "warehouse", "warehouse code"] },
      { field: "department_code", label: "Phong ban", required: false, type: "text", aliases: ["phong ban", "bo phan", "department"] },
      { field: "asset_group", label: "Nhom tai san", required: true, type: "text", aliases: ["nhom tai san", "nhom ccdc", "asset group", "group"] },
      { field: "quantity", label: "So luong", required: true, type: "number", aliases: ["so luong", "quantity", "qty"] },
      { field: "purchase_date", label: "Ngay mua", required: true, type: "date", aliases: ["ngay mua", "ngay nhap", "purchase date", "date"] },
      // Khách theo dõi tài sản kiểu quản trị (đếm cái, gắn phòng ban) chứ không làm kế toán,
      // nên nguyên giá không bắt buộc; chỉ tài sản ghi công nợ mới cần nguyên giá thật.
      { field: "original_cost", label: "Nguyen gia", required: false, type: "number", aliases: ["nguyen gia", "gia tri", "original cost", "cost"] },
      { field: "useful_life_months", label: "So ky phan bo/khau hao", required: false, type: "number", aliases: ["so ky phan bo", "so thang phan bo", "so ky khau hao", "useful life months"] },
      { field: "depreciation_start_date", label: "Ngay bat dau phan bo", required: false, type: "date", aliases: ["ngay bat dau phan bo", "ngay bat dau khau hao", "depreciation start date"] },
      { field: "residual_value", label: "Gia tri thu hoi", required: false, type: "number", aliases: ["gia tri thu hoi", "gia tri con lai toi thieu", "residual value"] },
      { field: "supplier_code", label: "Ma nha cung cap", required: false, type: "text", aliases: ["ma nha cung cap", "ma ncc", "supplier code"] },
      { field: "supplier_name", label: "Ten nha cung cap", required: false, type: "text", aliases: ["ten nha cung cap", "ten ncc", "supplier name"] },
      { field: "payment_status", label: "Thanh toan", required: false, type: "text", aliases: ["thanh toan", "trang thai thanh toan", "payment status"] },
      { field: "payable_amount", label: "So tien cong no", required: false, type: "number", aliases: ["so tien cong no", "cong no phai tra", "payable amount"] },
      { field: "payment_due_date", label: "Han thanh toan", required: false, type: "date", aliases: ["han thanh toan", "ngay den han", "payment due date"] },
      { field: "status", label: "Trang thai", required: false, type: "text", aliases: ["trang thai", "status"] },
      { field: "image_url", label: "URL hinh anh", required: false, type: "text", aliases: ["url hinh anh", "hinh anh", "image", "image url"] },
      { field: "note", label: "Ghi chu", required: false, type: "text", aliases: ["ghi chu", "note"] },
    ],
  },
  {
    code: "CUSTOMER_RECEIPT_V1",
    importType: "VOUCHER",
    name: "Chi tiết Thu - mẫu khách",
    description: "Adapter bảng Chi tiết Thu trong feedback, hỗ trợ sheet Thu hoặc khối Chi tiết thu.",
    preferredSheetNames: ["Thu", "Chi tiet thu", "Chi tiết thu"],
    sectionMarkers: ["Chi tiet thu", "Chi tiết thu"],
    stopSectionMarkers: ["Chi tiet chi", "Chi tiết chi"],
    defaultValues: { voucher_type: "RECEIPT" },
    fields: [
      { field: "voucher_type", label: "Loại phiếu", required: true, type: "text", aliases: [], hiddenFromMapping: true },
      { field: "branch_code", label: "Cửa hàng", required: true, type: "text", aliases: ["chi nhanh", "branch", "branch code"], hiddenFromMapping: true },
      { field: "voucher_date", label: "Ngày", required: true, type: "date", aliases: ["ngay", "ngay chung tu", "ngay giao dich"] },
      { field: "source_document_code", label: "Số chứng từ", required: false, type: "text", aliases: ["so chung tu", "so chung tu he thong tu sinh", "so chung tu he thong tu sinh"] },
      { field: "source_scope", label: "Loại nguồn", required: true, type: "text", aliases: ["loai nguon"] },
      { field: "category_code", label: "Loại thu", required: true, type: "text", aliases: ["loai thu", "ma khoan muc", "nhom thu"] },
      { field: "description", label: "Mô tả giao dịch", required: true, type: "text", aliases: ["mo ta giao dich", "dien giai", "noi dung"] },
      { field: "amount", label: "Số tiền thực thu", required: true, type: "number", aliases: ["so tien thuc thu", "so tien", "tien thu"] },
      { field: "money_source_code", label: "Nguồn thu", required: true, type: "text", aliases: ["nguon thu", "nguon tien", "nguon quy", "ngan hang", "tai khoan"] },
      { field: "external_ref", label: "Số giao dịch", required: false, type: "text", aliases: ["so giao dich", "ma giao dich", "reference"] },
      { field: "counterparty_account_no", label: "Số tài khoản đối ứng", required: false, type: "text", aliases: ["so tai khoan doi ung", "tai khoan doi ung"] },
      { field: "counterparty_account_name", label: "Tên tài khoản đối ứng", required: false, type: "text", aliases: ["ten tai khoan doi ung"] },
      { field: "partner_code", label: "Mã khách hàng", required: false, type: "text", aliases: ["ma khach hang", "ma doi tac", "partner code"] },
      { field: "partner_name", label: "Tên khách hàng", required: false, type: "text", aliases: ["ten khach hang", "ten doi tac", "partner name"] },
      { field: "deposit_action", label: "Hướng xử lý", required: false, type: "text", aliases: ["huong xu ly", "xu ly tien coc", "deposit action", "can tru vao bill", "hoan coc", "khach chuyen bo sung"] },
      { field: "deposit_code", label: "Mã tiền cọc", required: false, type: "text", aliases: ["ma tien coc", "ma coc", "deposit code"] },
      { field: "debt_action", label: "Xử lý công nợ", required: false, type: "text", aliases: ["xu ly cong no", "giam tru cong no", "thanh toan cong no", "debt action"] },
      { field: "debt_reference", label: "Mã công nợ", required: false, type: "text", aliases: ["ma cong no", "so chung tu cong no", "debt reference"] },
    ],
  },
  {
    code: "CUSTOMER_PAYMENT_V1",
    importType: "VOUCHER",
    name: "Chi tiết Chi - mẫu khách",
    description: "Adapter bảng Chi tiết Chi trong feedback, hỗ trợ sheet Chi hoặc khối Chi tiết chi.",
    preferredSheetNames: ["Chi", "Chi tiet chi", "Chi tiết chi"],
    sectionMarkers: ["Chi tiet chi", "Chi tiết chi"],
    defaultValues: { voucher_type: "PAYMENT" },
    fields: [
      { field: "voucher_type", label: "Loại phiếu", required: true, type: "text", aliases: [], hiddenFromMapping: true },
      { field: "branch_code", label: "Cửa hàng", required: true, type: "text", aliases: ["chi nhanh", "branch", "branch code"], hiddenFromMapping: true },
      { field: "voucher_date", label: "Ngày", required: true, type: "date", aliases: ["ngay", "ngay chung tu", "ngay giao dich"] },
      { field: "source_document_code", label: "Số chứng từ", required: false, type: "text", aliases: ["so chung tu", "so chung tu he thong tu sinh", "so chung tu he thong tu sinh"] },
      { field: "source_scope", label: "Loại nguồn", required: true, type: "text", aliases: ["loai nguon"] },
      { field: "category_code", label: "Loại chi", required: true, type: "text", aliases: ["loai chi", "loai chi phi", "loai thu", "ma khoan muc", "nhom chi"] },
      { field: "description", label: "Mô tả giao dịch", required: true, type: "text", aliases: ["mo ta giao dich", "dien giai", "noi dung"] },
      { field: "amount", label: "Số tiền thực chi", required: true, type: "number", aliases: ["so tien thuc chi", "so tien", "tien chi"] },
      { field: "money_source_code", label: "Nguồn chi", required: true, type: "text", aliases: ["nguon chi", "nguon thu", "nguon tien", "nguon quy", "ngan hang", "tai khoan"] },
      { field: "external_ref", label: "Số giao dịch", required: false, type: "text", aliases: ["so giao dich", "ma giao dich", "reference"] },
      { field: "counterparty_account_no", label: "Số tài khoản đối ứng", required: false, type: "text", aliases: ["so tai khoan doi ung", "tai khoan doi ung"] },
      { field: "counterparty_account_name", label: "Tên tài khoản đối ứng", required: false, type: "text", aliases: ["ten tai khoan doi ung"] },
      { field: "partner_code", label: "Mã nhà cung cấp", required: false, type: "text", aliases: ["ma nha cung cap", "ma ncc", "ma doi tac"] },
      { field: "partner_name", label: "Tên nhà cung cấp", required: false, type: "text", aliases: ["ten nha cung cap", "ten ncc", "ten doi tac"] },
      { field: "deposit_action", label: "Hướng xử lý", required: false, type: "text", aliases: ["huong xu ly", "xu ly tien coc", "deposit action", "can tru vao bill", "hoan coc", "khach chuyen bo sung"] },
      { field: "deposit_code", label: "Mã tiền cọc", required: false, type: "text", aliases: ["ma tien coc", "ma coc", "deposit code"] },
      { field: "debt_action", label: "Xử lý công nợ", required: false, type: "text", aliases: ["xu ly cong no", "giam tru cong no", "thanh toan cong no", "debt action"] },
      { field: "debt_reference", label: "Mã công nợ", required: false, type: "text", aliases: ["ma cong no", "so chung tu cong no", "debt reference"] },
      { field: "allocation_months", label: "Số kỳ phân bổ", required: false, type: "number", aliases: ["so ky phan bo", "so thang phan bo"] },
      { field: "allocation_start_period", label: "Kỳ bắt đầu phân bổ", required: false, type: "text", aliases: ["ky bat dau phan bo", "bat dau phan bo"] },
    ],
  },
  {
    code: "VOUCHER_STANDARD_V2",
    importType: "VOUCHER",
    name: "Chứng từ Thu/Chi chuẩn",
    description: "Template chuẩn khi một sheet chứa cả Thu và Chi và có cột Loại phiếu.",
    fields: [
      { field: "voucher_type", label: "Loại phiếu", required: true, type: "text", aliases: ["loai phieu", "loai chung tu", "voucher type", "type"] },
      { field: "voucher_date", label: "Ngày chứng từ", required: true, type: "date", aliases: ["ngay gd", "ngay", "ngay chung tu", "date", "voucher date"] },
      { field: "branch_code", label: "Cửa hàng", required: true, type: "text", aliases: ["chi nhanh", "branch", "branch code"] },
      { field: "source_scope", label: "Loại nguồn", required: false, type: "text", aliases: ["loai nguon", "source scope"] },
      { field: "money_source_code", label: "Nguồn tiền", required: true, type: "text", aliases: ["nguon tien", "nguon quy", "money source", "money source code"] },
      { field: "amount", label: "Số tiền", required: true, type: "number", aliases: ["so tien", "tien", "amount"] },
      { field: "partner_code", label: "Mã đối tác", required: false, type: "text", aliases: ["ma doi tac", "partner code", "partner"] },
      { field: "partner_name", label: "Tên đối tác", required: false, type: "text", aliases: ["ten doi tac", "partner name"] },
      { field: "category_code", label: "Mã khoản mục", required: true, type: "text", aliases: ["ma khoan muc", "nhom thu chi", "category code", "category"] },
      { field: "external_ref", label: "Số giao dịch", required: false, type: "text", aliases: ["so giao dich", "ma giao dich", "reference"] },
      { field: "description", label: "Diễn giải", required: true, type: "text", aliases: ["dien giai", "noi dung", "description", "mo ta giao dich"] },
    ],
  },
  {
    code: "INTERNAL_TRANSFER_STANDARD_V1",
    importType: "INTERNAL_TRANSFER",
    name: "Điều tiền nội bộ",
    description: "Chuyển tiền giữa hai nguồn tiền, không ghi nhận doanh thu hoặc chi phí. Nguồn nhận được phép thuộc nhà hàng khác — khi đó phiếu sinh công nợ nội bộ: bên chuyển phải thu, bên nhận phải trả.",
    fields: [
      { field: "branch_code", label: "Cửa hàng", required: true, type: "text", aliases: ["chi nhanh", "branch"], hiddenFromMapping: true },
      { field: "transfer_date", label: "Ngày", required: true, type: "date", aliases: ["ngay", "ngay chuyen", "ngay giao dich"] },
      { field: "from_money_source_code", label: "Từ nguồn tiền", required: true, type: "text", aliases: ["tu nguon tien", "nguon chuyen", "tai khoan chuyen"] },
      { field: "to_money_source_code", label: "Đến nguồn tiền", required: true, type: "text", aliases: ["den nguon tien", "nguon nhan", "tai khoan nhan"], note: "Được phép là nguồn tiền của nhà hàng khác (điều tiền qua lại giữa hai nhà hàng). Khi đó phiếu tự ghi công nợ nội bộ: bên chuyển phải thu, bên nhận phải trả." },
      { field: "amount", label: "Số tiền", required: true, type: "number", aliases: ["so tien", "amount"] },
      { field: "external_ref", label: "Số giao dịch", required: false, type: "text", aliases: ["so giao dich", "ma giao dich", "reference"] },
      { field: "description", label: "Diễn giải", required: true, type: "text", aliases: ["dien giai", "noi dung", "mo ta giao dich"] },
    ],
  },
  {
    code: "DEBT_OPENING_STANDARD_V1",
    importType: "DEBT_OPENING",
    name: "Công nợ đầu kỳ",
    description: "Import phải thu/phải trả bên ngoài hoặc nội bộ trước khi go-live.",
    fields: [
      { field: "branch_code", label: "Cửa hàng", required: true, type: "text", aliases: ["chi nhanh", "branch"], hiddenFromMapping: true },
      { field: "debt_type", label: "Loại công nợ", required: true, type: "text", aliases: ["loai cong no", "phai thu phai tra"] },
      { field: "partner_group", label: "Nhóm đối tượng", required: true, type: "text", aliases: ["nhom doi tuong", "loai nguon", "ben trong ben ngoai"] },
      { field: "document_date", label: "Ngày", required: true, type: "date", aliases: ["ngay", "ngay chung tu"] },
      { field: "document_code", label: "Số chứng từ", required: false, type: "text", aliases: ["so chung tu", "ma chung tu"] },
      { field: "category_code", label: "Loại thu/chi", required: false, type: "text", aliases: ["loai thu", "loai chi", "loai chi phi"] },
      { field: "partner_code", label: "Mã đối tượng", required: true, type: "text", aliases: ["ma doi tuong", "ma khach hang", "ma nha cung cap", "ma ncc"] },
      { field: "partner_name", label: "Tên đối tượng", required: false, type: "text", aliases: ["ten doi tuong", "ten khach hang", "ten nha cung cap", "ten ncc"] },
      { field: "description", label: "Diễn giải", required: true, type: "text", aliases: ["dien giai", "mo ta giao dich", "noi dung"] },
      { field: "amount", label: "Số tiền", required: true, type: "number", aliases: ["so tien", "amount"] },
      { field: "due_date", label: "Hạn thanh toán", required: false, type: "date", aliases: ["han thanh toan", "ngay den han"] },
      { field: "allocation_months", label: "Số kỳ phân bổ", required: false, type: "number", aliases: ["so ky phan bo", "so thang phan bo"] },
      { field: "allocation_start_period", label: "Kỳ bắt đầu phân bổ", required: false, type: "text", aliases: ["ky bat dau phan bo", "bat dau phan bo"] },
      // Chi phí phát sinh trong kỳ hay số dư mang sang: quyết định khoản này có lên P&L không.
      // Bỏ trống = số dư đầu kỳ, giữ đúng cách hiểu của các file đã import trước đây.
      { field: "expense_type", label: "Loại phát sinh", required: false, type: "text", aliases: ["loai phat sinh", "phat sinh trong ky", "so du dau ky", "ghi chi phi"] },
      { field: "pnl_item_code", label: "Hạng mục P&L", required: false, type: "text", aliases: ["hang muc p&l", "hang muc pnl", "ma hang muc p&l", "pnl item", "pnl item code"] },
    ],
  },
  {
    code: "DEBT_RECEIVABLE_EXTERNAL_V1",
    importType: "DEBT_OPENING",
    name: "Công nợ phải thu bên ngoài",
    description: "Import phải thu khách hàng bên ngoài theo mẫu công nợ của khách.",
    preferredSheetNames: ["Phai thu ngoai", "Phải thu ngoài", "Cong no phai thu", "Công nợ phải thu"],
    sectionMarkers: ["Phai thu ngoai", "Phải thu ngoài"],
    stopSectionMarkers: ["Phai tra ngoai", "Phải trả ngoài", "Phai thu phai tra noi bo", "Phải thu & phải trả nội bộ"],
    defaultValues: { debt_type: "RECEIVABLE", partner_group: "EXTERNAL" },
    fields: [
      { field: "branch_code", label: "Cửa hàng", required: true, type: "text", aliases: ["chi nhanh", "branch"], hiddenFromMapping: true },
      { field: "debt_type", label: "Loại công nợ", required: true, type: "text", aliases: [], hiddenFromMapping: true },
      { field: "partner_group", label: "Nhóm đối tượng", required: true, type: "text", aliases: [], hiddenFromMapping: true },
      { field: "document_date", label: "Ngày", required: true, type: "date", aliases: ["ngay", "ngay chung tu"] },
      { field: "document_code", label: "Số chứng từ", required: false, type: "text", aliases: ["so chung tu", "so chung tu he thong tu sinh", "ma chung tu"] },
      { field: "category_code", label: "Loại thu", required: false, type: "text", aliases: ["loai thu", "ma khoan muc"] },
      { field: "partner_code", label: "Mã khách hàng", required: true, type: "text", aliases: ["ma khach hang", "ma doi tuong"] },
      { field: "partner_name", label: "Tên khách hàng", required: false, type: "text", aliases: ["ten khach hang", "ten doi tuong"] },
      { field: "description", label: "Diễn giải", required: true, type: "text", aliases: ["dien giai", "mo ta giao dich", "noi dung"] },
      { field: "amount", label: "Số tiền", required: true, type: "number", aliases: ["so tien", "amount"] },
      { field: "due_date", label: "Hạn thanh toán", required: false, type: "date", aliases: ["han thanh toan", "ngay den han"] },
    ],
  },
  {
    code: "DEBT_PAYABLE_EXTERNAL_V1",
    importType: "DEBT_OPENING",
    name: "Công nợ phải trả bên ngoài",
    description: "Import phải trả nhà cung cấp bên ngoài, có thể khai báo số kỳ phân bổ chi phí.",
    preferredSheetNames: ["Phai tra ngoai", "Phải trả ngoài", "Cong no phai tra", "Công nợ phải trả"],
    sectionMarkers: ["Phai tra ngoai", "Phải trả ngoài"],
    stopSectionMarkers: ["Phai thu ngoai", "Phải thu ngoài", "Phai thu phai tra noi bo", "Phải thu & phải trả nội bộ"],
    defaultValues: { debt_type: "PAYABLE", partner_group: "EXTERNAL" },
    fields: [
      { field: "branch_code", label: "Cửa hàng", required: true, type: "text", aliases: ["chi nhanh", "branch"], hiddenFromMapping: true },
      { field: "debt_type", label: "Loại công nợ", required: true, type: "text", aliases: [], hiddenFromMapping: true },
      { field: "partner_group", label: "Nhóm đối tượng", required: true, type: "text", aliases: [], hiddenFromMapping: true },
      { field: "document_date", label: "Ngày", required: true, type: "date", aliases: ["ngay", "ngay chung tu"] },
      { field: "document_code", label: "Số chứng từ", required: false, type: "text", aliases: ["so chung tu", "so chung tu he thong tu sinh", "ma chung tu"] },
      { field: "category_code", label: "Loại chi phí", required: false, type: "text", aliases: ["loai chi phi", "loai chi", "ma khoan muc"] },
      { field: "partner_code", label: "Mã nhà cung cấp", required: true, type: "text", aliases: ["ma nha cung cap", "ma ncc", "ma doi tuong"] },
      { field: "partner_name", label: "Tên nhà cung cấp", required: false, type: "text", aliases: ["ten nha cung cap", "ten ncc", "ten doi tuong"] },
      { field: "description", label: "Diễn giải", required: true, type: "text", aliases: ["dien giai", "mo ta giao dich", "noi dung"] },
      { field: "amount", label: "Số tiền", required: true, type: "number", aliases: ["so tien", "amount"] },
      { field: "due_date", label: "Hạn thanh toán", required: false, type: "date", aliases: ["han thanh toan", "ngay den han"] },
      { field: "allocation_months", label: "Số kỳ phân bổ", required: false, type: "number", aliases: ["so ky phan bo", "so thang phan bo"] },
      { field: "allocation_start_period", label: "Kỳ bắt đầu phân bổ", required: false, type: "text", aliases: ["ky bat dau phan bo", "bat dau phan bo"] },
      // Chi phí phát sinh trong kỳ hay số dư mang sang: quyết định khoản này có lên P&L không.
      // Bỏ trống = số dư đầu kỳ, giữ đúng cách hiểu của các file đã import trước đây.
      { field: "expense_type", label: "Loại phát sinh", required: false, type: "text", aliases: ["loai phat sinh", "phat sinh trong ky", "so du dau ky", "ghi chi phi"] },
      { field: "pnl_item_code", label: "Hạng mục P&L", required: false, type: "text", aliases: ["hang muc p&l", "hang muc pnl", "ma hang muc p&l", "pnl item", "pnl item code"] },
    ],
  },
  {
    code: "DEBT_INTERNAL_V1",
    importType: "DEBT_OPENING",
    name: "Công nợ nội bộ",
    description: "Import phải thu/phải trả nội bộ giữa các đối tượng/cửa hàng.",
    preferredSheetNames: ["Noi bo", "Nội bộ", "Cong no noi bo", "Công nợ nội bộ"],
    sectionMarkers: ["Phai thu phai tra noi bo", "Phải thu & phải trả nội bộ", "Noi bo", "Nội bộ"],
    defaultValues: { partner_group: "INTERNAL" },
    fields: [
      { field: "branch_code", label: "Cửa hàng", required: true, type: "text", aliases: ["chi nhanh", "branch"], hiddenFromMapping: true },
      { field: "partner_group", label: "Nhóm đối tượng", required: true, type: "text", aliases: [], hiddenFromMapping: true },
      { field: "debt_type", label: "Loại công nợ", required: true, type: "text", aliases: ["loai cong no", "phai thu phai tra"] },
      { field: "document_date", label: "Ngày", required: true, type: "date", aliases: ["ngay", "ngay chung tu"] },
      { field: "document_code", label: "Số chứng từ", required: false, type: "text", aliases: ["so chung tu", "so chung tu he thong tu sinh", "ma chung tu"] },
      { field: "category_code", label: "Loại thu/chi", required: false, type: "text", aliases: ["loai thu", "loai chi", "loai chi phi"] },
      { field: "partner_code", label: "Mã đối tượng", required: true, type: "text", aliases: ["ma doi tuong", "ma khach hang", "ma nha cung cap", "ma ncc"] },
      { field: "partner_name", label: "Tên đối tượng", required: false, type: "text", aliases: ["ten doi tuong", "ten khach hang", "ten nha cung cap", "ten ncc"] },
      { field: "description", label: "Diễn giải", required: true, type: "text", aliases: ["dien giai", "mo ta giao dich", "noi dung"] },
      { field: "amount", label: "Số tiền", required: true, type: "number", aliases: ["so tien", "amount"] },
      { field: "due_date", label: "Hạn thanh toán", required: false, type: "date", aliases: ["han thanh toan", "ngay den han"] },
    ],
  },
];

export function getImportTemplate(importType: ImportType, templateCode?: string) {
  if (templateCode) {
    return importTemplates.find((template) => template.importType === importType && template.code === templateCode);
  }
  return importTemplates.find((template) => template.importType === importType);
}

export function normalizeHeader(value: string) {
  return value
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[()\[\]{}]/g, " ")
    .replace(/[\\/_-]+/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
