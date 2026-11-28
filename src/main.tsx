import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { App } from './App';
import { CatalogProvider } from './context/CatalogContext';
import { CartProvider } from './context/CartContext';
import { OrderProvider } from './context/OrderContext';
import { ToastProvider } from './context/ToastContext';
import { forwardAuthRedirectToAdmin } from './services/authRedirect';
import './styles.css';
import './styles-v2.css';

// Retorno do link de recuperação de senha que caiu fora de /admin (fallback
// do Supabase para o site_url): encaminha antes de montar as rotas.
forwardAuthRedirectToAdmin(window.location, window.history);

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <BrowserRouter>
      <CatalogProvider>
        <CartProvider>
          <OrderProvider>
            <ToastProvider>
              <App />
            </ToastProvider>
          </OrderProvider>
        </CartProvider>
      </CatalogProvider>
    </BrowserRouter>
  </React.StrictMode>,
);
