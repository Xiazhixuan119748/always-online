export interface ExtractedExpressInfo {
  trackingNumbers: Array<{ carrier: string; number: string }>;
  pickupCode: string | null;
}

const CARRIER_PATTERNS: Array<{ carrier: string; regex: RegExp }> = [
  { carrier: '顺丰', regex: /\bSF\d{12,15}\b/gi },
  { carrier: '京东', regex: /\bJD[A-Z0-9]{11,15}\b/gi },
  { carrier: '中通', regex: /\b(?:73|75|78)\d{12}\b/g },
  { carrier: '圆通', regex: /\bYT\d{13}\b/gi },
  { carrier: '申通', regex: /\b77\d{13}\b/g },
  { carrier: '韵达', regex: /\b(?:43|46)\d{13}\b/g },
  { carrier: '邮政/EMS', regex: /\b(?:98|97)\d{11,13}\b/g },
];

/**
 * Deterministic extractor for Chinese express tracking numbers & pickup codes
 * from incoming SMS, email, or notification bridge payloads (0 Tokens).
 */
export function extractExpressInfo(text: string): ExtractedExpressInfo {
  const seen = new Set<string>();
  const trackingNumbers: Array<{ carrier: string; number: string }> = [];

  for (const { carrier, regex } of CARRIER_PATTERNS) {
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const num = match[0].toUpperCase();
      if (!seen.has(num)) {
        seen.add(num);
        trackingNumbers.push({ carrier, number: num });
      }
    }
  }

  // Common pickup code formats: "取件码 8-2-1043", "取件码：123456", "凭A12-3456领取"
  const pickupMatch = text.match(
    /(?:取件码|取货码|提货码|验证码|凭码)[：:\s]*([A-Za-z0-9]{1,4}(?:-[A-Za-z0-9]{1,5}){1,3}|[0-9]{4,8})/
  );

  return {
    trackingNumbers,
    pickupCode: pickupMatch ? pickupMatch[1] : null,
  };
}
