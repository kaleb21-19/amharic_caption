// The AC brand mark (same drawing as the panel and Studio).
export default function BrandMark({ small = false }) {
  return (
    <span className={small ? "brand-mark brand-mark-sm" : "brand-mark"} aria-hidden="true">
      <svg viewBox="0 0 512 512" focusable="false">
        <rect width="512" height="512" rx="114" fill="#0E1714"/>
        <path d="M378.5 173.3 A147.8 147.8 0 1 0 378.5 338.7" fill="none" stroke="#2FE38A" strokeWidth="40.3" strokeLinecap="round"/>
        <path d="M195.5 326.6 L245.9 160.3 L296.3 326.6" fill="none" stroke="#F5F8F6" strokeWidth="40.3" strokeLinecap="round" strokeLinejoin="round"/>
        <rect x="196.8" y="235.8" width="227.2" height="40.3" rx="20.2" fill="#9BF5C2"/>
      </svg>
    </span>
  );
}
