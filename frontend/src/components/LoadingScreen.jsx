// CodeCraft loading animation: the logo, with the CODECRAFT letters rising in
// a wave (CODE in navy, CRAFT in orange, like the logo).
//
//   <LoadingScreen />                      full page (app start)
//   <LoadingScreen compact label="..." />  inside a page or tab
//
// The same look is written straight into index.html, so it shows before the
// app has even downloaded. Styles: .cc-loader* in index.css.

const LETTERS = 'CODECRAFT'.split('');

export default function LoadingScreen({ compact = false, label = null }) {
  return (
    <div
      role="status"
      aria-live="polite"
      className={compact ? 'cc-loader cc-loader--compact' : 'cc-loader cc-loader--full'}
    >
      <svg className="cc-loader__mark" viewBox="0 0 64 64" fill="none" aria-hidden="true">
        {/* The ring and arrowhead turn; the </> stays still. */}
        <g className="cc-loader__orbit">
          <path className="cc-loader__ring" d="M40.3 17.8A18.5 18.5 0 1 0 48.7 30.3" strokeWidth="5" strokeLinecap="round" />
          <path className="cc-loader__arrow" d="M37.9 23.7L53.5 17.9L50.7 35.7Z" />
        </g>
        <g className="cc-loader__code-mark" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="M25.5 29.1L21.7 33.5L25.5 37.9" />
          <path d="M32.1 27.5L28.7 39.5" />
          <path d="M35.3 29.1L39.1 33.5L35.3 37.9" />
        </g>
      </svg>
      <div className="cc-loader__word" aria-hidden="true">
        {LETTERS.map((ch, i) => (
          <span key={i} className={i < 4 ? 'cc-loader__code' : 'cc-loader__craft'} style={{ animationDelay: `${i * 0.08}s` }}>
            {ch}
          </span>
        ))}
      </div>
      <span className="cc-loader__label">{label || 'Loading CodeCraft…'}</span>
    </div>
  );
}
