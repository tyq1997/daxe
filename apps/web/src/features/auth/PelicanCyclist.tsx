export function PelicanCyclist(): JSX.Element {
  return (
    <svg className="auth-cyclist" aria-hidden="true" focusable="false" viewBox="0 0 420 330" fill="none" strokeLinecap="round" strokeLinejoin="round">
      <defs>
        <linearGradient id="auth-bike-plumage" x2=".38" y2="1" gradientUnits="objectBoundingBox">
          <stop stopColor="#fffef3"/><stop offset=".64" stopColor="#fff3d8"/><stop offset="1" stopColor="#ceddd0"/>
        </linearGradient>
        <linearGradient id="auth-bike-pouch" x2=".3" y2="1">
          <stop stopColor="#ffd681"/><stop offset="1" stopColor="#ee9a51"/>
        </linearGradient>
        <radialGradient id="auth-bike-shade"><stop stopColor="#7e6149" stopOpacity=".40"/><stop offset="1" stopColor="#090b0b" stopOpacity="0"/></radialGradient>
        <g id="auth-bike-wheel">
          <circle r="53" fill="#171b1c" fillOpacity=".04" stroke="#121617" strokeWidth="8"/>
          <circle r="56.5" stroke="#87908e" strokeWidth="1"/>
          <circle r="49.5" stroke="#bfc6bf" strokeWidth="2.3"/>
          <g className="wheel-spin">
            <path d="M49.0 0.0l-98.0 0.0 M45.3 18.8l-90.5 -37.5 M34.6 34.6l-69.3 -69.3 M18.8 45.3l-37.5 -90.5 M0.0 49.0l-0.0 -98.0 M-18.8 45.3l37.5 -90.5 M-34.6 34.6l69.3 -69.3 M-45.3 18.8l90.5 -37.5" stroke="#536e70" strokeOpacity=".72" strokeWidth="1.2"/>
            <path d="M38 -24l5 -3" stroke="#decea5" strokeWidth="3"/>
          </g>
          <circle r="4" fill="#ebe8d9" stroke="#414846" strokeWidth="2"/>
        </g>
        <path id="auth-bike-foot" d="M-6 -5q3 -3 7 0l12 4 6 1q1 2 -2 3L1 3q-8 0 -7 -8Z"/>
      </defs>


      <ellipse cx="209" cy="298" rx="157" ry="11" fill="url(#auth-bike-shade)"/>
      <path d="M63 295h76m139 0h54" stroke="#c2c5ba" strokeOpacity=".3"/>
      <use href="#auth-bike-wheel" x="110" y="238"/>
      <use href="#auth-bike-wheel" x="305" y="238"/>

      {/* Far leg passes behind the frame. Both pedals share the crank phase. */}
      <path className="far-leg" d="M146 161 L186 187 L169 232" stroke="#878a7d" strokeWidth="6"/>
      <g transform="translate(185 232)"><g className="far-pedal">
        <use href="#auth-bike-foot" fill="#a3997e" stroke="#303837" strokeWidth="1.5"/>
        <path d="M-5 5h21" stroke="#858a82" strokeWidth="3"/>
      </g></g>

      {/* Lugged touring bicycle, chain case and swept handlebars. */}
      <g stroke="#151d1e" strokeWidth="8.8">
        <path d="M110 238L152 177l33 62-75-1 47-51m-5-10 114-11-81 73m81-73 8 22 31 50"/>
      </g>
      <path d="M110 238l42-61 33 62-75-1m42-61 114-11-81 73m81-73 8 22" stroke="#29aa99" strokeWidth="5.8"/>
      <path d="M153 175l111-11m-76 70 76-64" stroke="#c2f0cf" strokeWidth="1.3"/>
      <path d="M274 188q8 36 31 50" stroke="#66caba" strokeWidth="5.5"/>
      <path d="M148 167l6 15m112-14-7-20 10-5q8-3 11 2" stroke="#d3d3c7" strokeWidth="4.5"/>
      <path d="M279 144q3 4-1 8l-8 3" stroke="#161b1b" strokeWidth="5"/>
      <path d="M274 153q20 14 9 44" stroke="#96a29e" strokeWidth="1.5"/>
      <path d="M130 163q4-5 12-4l22 3q5 2 0 4l-24 2q-8 0-10-5Z" fill="#764d40" stroke="#b0ada0" strokeWidth="1.5"/>
      <path d="M104 232q-5 8 3 13l77 5a12 12 0 1 0 0-23Z" fill="#328e84" stroke="#c2c3b5" strokeWidth="1.6"/>
      <path d="M114 238l61 1" stroke="#90a099" strokeWidth="1.2"/>
      <g transform="translate(185 237)">
        <circle r="8" fill="#778981" stroke="#d1d2c7" strokeWidth="1.8"/>
        <g className="crank"><path d="M-16 0h32" stroke="#313936" strokeWidth="5"/><path d="M0 0h16" stroke="#d6d7cd" strokeWidth="3"/></g>
        <circle r="2.6" fill="#e6e3d6"/>
      </g>
      <path className="near-leg" d="M152 161 L194 185 L201 232" stroke="#c3b699" strokeWidth="6.5"/>
      <g transform="translate(185 232)"><g className="near-pedal">
        <use href="#auth-bike-foot" fill="#d6b58b" stroke="#3c403a" strokeWidth="1.6"/>
        <path d="M-5 5h21" stroke="#202523" strokeWidth="4.5"/><path d="M-4 4h19" stroke="#d1d3c6" strokeWidth="1.5"/>
      </g></g>

      {/* A white pelican with a long bill, throat pouch and dark flight feathers. */}
      <g className="rider" stroke="#333c3b" strokeWidth="1.8">
        <path d="M198 121q19 5 33 13 18 10 38 9l6 3q-3 6-21 6-39-1-67-13Z" fill="#abc8b9"/>
        <path d="M98 145l-24 6 18 2-12 5q24 5 49-6" fill="#6c7f7d"/>
        <path d="M91 146c19-10 39-29 66-35 15-3 27-4 34-14 7-10 5-26 12-43 5-13 16-20 30-18 14 2 23 13 22 24-1 9-8 18-15 25-15 16-12 36-24 52-14 19-36 29-65 27-24-1-48-7-60-18Z" fill="url(#auth-bike-plumage)"/>
        <path d="M212 75c-3 18-1 33-12 46m19-39c-4 12-5 21-5 28" stroke="#abb6b0" strokeWidth="1.65"/>
        <path d="M180 119c-20-8-38-1-54 8l-31 17c20 10 42 10 63 3 13-4 22-11 29-19" fill="#d5e3d9"/>
        <path d="M150 137q-23 13-49 10 11 9 38 6l-10 3c19 1 38-5 51-19" fill="#7fa39f" stroke="none"/>
        <path d="M108 146q20 3 38-8m-26 13q22 1 37-9m-11 8q14-3 23-9" stroke="#e0e1d6" strokeWidth="1.35"/>
        <path d="M237 66q24-1 48 6l48 11q5 1 7-1c-6 12-17 18-35 21-28 5-55 0-63-13-4-7-6-16-5-24Z" fill="url(#auth-bike-pouch)"/>
        <path d="M238 65q14-4 25 0l75 15q5 1 2 6l-3 4-1-5-72-6-25-6Z" fill="#ffbf55"/>
        <path d="M251 78q9 17 25 20m-15-18q11 15 25 18" stroke="#d9904d" strokeWidth="1.2"/>
        <path d="M227 64q6-7 13-4" stroke="#828982" strokeWidth="2"/>
        <circle cx="235" cy="66" r="3" fill="#1f2929" stroke="none"/>
        <circle cx="236" cy="65" r=".8" fill="#fff" stroke="none"/>
        <g stroke="#354441">
          <path d="M198 55c-1-15 5-27 17-31 14-5 29 3 35 22l-6 5-46 7Z" fill="#ed7556"/>
          <path d="M217 25c10 1 18 10 22 23m-22-23c-7 5-10 15-10 26" stroke="#ffc58e" strokeWidth="1.35"/>
          <ellipse cx="217" cy="24" rx="3.3" ry="2" fill="#9d5142" strokeWidth="1"/>
          <path d="M198 53q24-8 51-8l2 6q-24 0-52 9Z" fill="#bd5945"/>
          <path d="M231 50c11-6 28-10 43-8 6 1 11 4 13 7-11-1-19 0-31 4-9 3-18 3-25-3Z" fill="#ffa56f"/>
          <path d="M239 53q9 1 20-3 17-6 28-1-10-1-25 5-14 5-23-1Z" fill="#aa5844" strokeWidth="1"/>
        </g>
      </g>
    </svg>
  );
}
