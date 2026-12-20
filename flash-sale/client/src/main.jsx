import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import Shop from './Shop.jsx';
import Simulator from './Simulator.jsx';
import './styles.css';

/** Three pages, one hash each: #/ is one shopper, #/rush is 20 customers, #/simulator is any crowd. */
function Root() {
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const on = () => {
      setHash(window.location.hash);
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  if (hash === '#/simulator') return <Simulator />;
  if (hash === '#/rush') return <App />;
  return <Shop />;
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <Root />
  </StrictMode>
);
