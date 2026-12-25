import { createContext, useContext, useEffect, useState, type AnchorHTMLAttributes, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

export type AdminRoute = '/' | '/records' | '/settings';

const KNOWN_ROUTES: readonly AdminRoute[] = ['/', '/records', '/settings'];
const DEFAULT_ROUTE_RAW: string = '{{defaultRoute}}';
export const DEFAULT_ROUTE: AdminRoute = KNOWN_ROUTES.includes(DEFAULT_ROUTE_RAW as AdminRoute)
  ? (DEFAULT_ROUTE_RAW as AdminRoute)
  : '/';

export function resolveRouteFromPathname(pathname: string): AdminRoute {
  if (pathname === '/records' || pathname === '/settings') {
    return pathname;
  }
  if (pathname === '/dashboard') {
    return '/';
  }
  if (pathname === '/') {
    return DEFAULT_ROUTE;
  }
  return DEFAULT_ROUTE;
}

export function routeToHref(route: AdminRoute): string {
  if (route === '/' && DEFAULT_ROUTE !== '/') {
    return '/dashboard';
  }
  return route;
}

interface RouterContextValue {
  route: AdminRoute;
  navigate: (next: AdminRoute) => void;
}

const RouterContext = createContext<RouterContextValue>({
  route: DEFAULT_ROUTE,
  navigate: () => undefined,
});

export function RouterProvider({ children }: { children: ReactNode }) {
  const [route, setRoute] = useState<AdminRoute>(() =>
    typeof window === 'undefined' ? DEFAULT_ROUTE : resolveRouteFromPathname(window.location.pathname),
  );

  useEffect(() => {
    if (typeof window !== 'undefined' && window.location.pathname === '/' && DEFAULT_ROUTE !== '/') {
      window.history.replaceState({}, '', DEFAULT_ROUTE);
    }
    const onPopState = () => {
      setRoute(resolveRouteFromPathname(window.location.pathname));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = (next: AdminRoute) => {
    const targetHref = routeToHref(next);
    if (typeof window !== 'undefined' && window.location.pathname !== targetHref) {
      window.history.pushState({}, '', targetHref);
    }
    setRoute(next);
  };

  return <RouterContext.Provider value={{ route, navigate }}>{children}</RouterContext.Provider>;
}

export function useRoute(): RouterContextValue {
  return useContext(RouterContext);
}

export interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> {
  to: AdminRoute;
}

export function Link({ to, className, onClick, children, ...props }: LinkProps) {
  const { navigate } = useRoute();
  return (
    <a
      href={routeToHref(to)}
      className={cn(className)}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
          return;
        }
        event.preventDefault();
        navigate(to);
      }}
      {...props}
    >
      {children}
    </a>
  );
}
