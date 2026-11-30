import { useEffect } from 'react';
import type { ReactNode } from 'react';
import brandMark from './assets/VanillaClub.png';
import './console.css';

export function ConsoleBrand() {
  return <div className="console-brand">
    <img src={brandMark} alt="" width={30} height={30} /><span>VanillaGame</span>
  </div>;
}

export function ConsoleAccess({ title, children }: { title: string; children: ReactNode }) {
  useEffect(() => {
    document.title = `${title} · VanillaGame`;
  }, [title]);
  return <main className="console-access">
    <div className="console-access-inner">
      <ConsoleBrand />
      <h1>{title}</h1>
      {children}
    </div>
  </main>;
}
