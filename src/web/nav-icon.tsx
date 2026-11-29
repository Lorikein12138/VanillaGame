const paths = {
  games: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  rooms: 'M4 6h16v14H4z M8 6V3h8v3 M4 11h16',
  results: 'M3 21h18 M6 17v-4 M12 17V9 M18 17V5',
  account: 'M4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2 M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0z',
  admin: 'M12 22s8-4 8-11V5l-8-3-8 3v6c0 7 8 11 8 11z M9 12l2 2 4-4',
  expand: 'M3 4h18v16H3z M9 4v16 M13 9l3 3-3 3',
  collapse: 'M3 4h18v16H3z M9 4v16 M16 9l-3 3 3 3',
};

export function NavIcon({ name }: { name: keyof typeof paths }) {
  return <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[name]} />
  </svg>;
}
