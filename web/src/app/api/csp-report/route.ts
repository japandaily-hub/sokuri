/**
 * CSP 違反レポートの受信口（src/lib/csp.ts の report-uri の送り先）。
 * 認証は無し（副作用はログ出力だけ）。大きさ・量・内容の制限は src/lib/csp-report.ts。
 */

import { createCspReportHandler } from "@/lib/csp-report";

export const POST = createCspReportHandler();
