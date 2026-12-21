import { type SessionClient } from './session.ts';
export interface AuthPageProps {
    mode: 'login' | 'register';
    session?: SessionClient;
    onSuccess?: () => void;
    onSwitchMode?: (mode: 'login' | 'register') => void;
    onSkip?: () => void;
}
export declare function AuthPage({ mode, session: sessionProp, onSuccess, onSwitchMode, onSkip }: AuthPageProps): JSX.Element;
