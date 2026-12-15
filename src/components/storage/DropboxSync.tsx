import { useState, useEffect, useRef } from "react";
import { AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogCancel } from '@/components/ui/alert-dialog';
import { DropboxAccountChange } from '@/services/dropboxJournal';
import { dropboxSession } from '@/utils/dropboxAccount';
import { getPlatformInfo } from '@/utils/platformDetection';
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { CheckCircle, ExternalLink, AlertCircle, Star } from "lucide-react";
import { DropboxIcon } from "./ProviderIcons";
import { useToast } from "@/hooks/use-toast";
import { CloudCredentialStorage } from "@/utils/cloudCredentialStorage";
import { SimpleModeCredentialStorage } from "@/utils/simpleModeCredentialStorage";
import { DropboxService, restoreDropbox } from "@/services/dropboxService";
import { connectionStateManager } from "@/services/connectionStateManager";
import { storageServiceV2 } from "@/services/storageServiceV2";
import { cloudStorageService } from "@/services/cloudStorageService";
import { 
  dropboxAuthorizationParams,
  generateCodeVerifier, 
  generateCodeChallenge, 
  generateOAuthState,
  getProviderFromState,
  storePKCEVerifier,
  retrievePKCEVerifier,
  validateTokenResponse,
  type TokenResponse,
  cleanOAuthUrl,
  checkOAuthRateLimit,
  getOAuthRedirectUri,
  markOAuthCodeProcessed,
  isOAuthCodeProcessed
} from "@/utils/oauth";
import { getEncryptionMode, isE2EEnabled } from "@/utils/encryptionModeStorage";
import { useTranslation } from "react-i18next";
import { oauthConfig, isDropboxConfigured } from "@/config/oauth";
import { isSigningOut } from "@/utils/signOutState";

interface DropboxSyncProps {
  onConfigChange?: (isConnected: boolean, isOAuthComplete?: boolean) => void;
  masterKey: CryptoKey | null;
  onRequirePassword?: (retryAction?: () => void) => void;
  isPrimary?: boolean;
}

export const DropboxSync = ({ onConfigChange, masterKey, onRequirePassword, isPrimary }: DropboxSyncProps) => {
  // Initialize isConnected from ConnectionStateManager only - single source of truth
  const [isConnected, setIsConnected] = useState(() => {
    return connectionStateManager.isConnected('Dropbox');
  });
  const [isConnecting, setIsConnecting] = useState(false);
  const [accountChange, setAccountChange] = useState<DropboxAccountChange | null>(null);
  const finishLink = useRef<(() => Promise<void>) | null>(null);
  const [isPrimaryLocal, setIsPrimaryLocal] = useState(false);
  const [pendingConnection, setPendingConnection] = useState(false);
  const { toast } = useToast();
  const { t } = useTranslation();
  
  // Ref to prevent double OAuth processing
  const processingOAuthRef = useRef(false);
  const processedCodesRef = useRef<Set<string>>(new Set());

  // Track if credentials have been loaded to prevent duplicate calls
  const credentialsLoadedRef = useRef(false);
  const deferred = useRef<DropboxService | null>(null);
  
  // Track OAuth call count for debugging
  const oauthCallCountRef = useRef(0);

  // Use ref to track isConnected to avoid stale closure in subscription
  const isConnectedRef = useRef(isConnected);
  useEffect(() => {
    isConnectedRef.current = isConnected;
  }, [isConnected]);

  // Subscribe to ConnectionStateManager for external disconnect events and primary status
  useEffect(() => {
    const handleManagerUpdate = () => {
      const managerConnected = connectionStateManager.isConnected('Dropbox');
      const primary = connectionStateManager.isPrimaryProvider('Dropbox');
      setIsPrimaryLocal(primary);
      
      // Use ref to avoid stale closure
      const currentlyConnected = isConnectedRef.current;
      
      // If manager says disconnected but we thought we were connected, update state
      if (!managerConnected && currentlyConnected) {
        if (import.meta.env.DEV) console.log('🔔 [Dropbox] External disconnect detected via manager');
        setIsConnected(false);
        credentialsLoadedRef.current = false;
      } else if (managerConnected && !currentlyConnected) {
        setIsConnected(true);
      }
    };
    
    // Initial check
    handleManagerUpdate();
    
    const unsubscribe = connectionStateManager.subscribe(handleManagerUpdate);
    return () => unsubscribe();
  }, []); // Empty deps - use ref for current state

  // Listen for password dialog cancellation to clear pending OAuth state
  useEffect(() => {
    const handlePasswordCancelled = () => {
      if (import.meta.env.DEV) console.log('🔄 [Dropbox] Password dialog cancelled - clearing pending state');
      
      // Clear pending connection state
      setPendingConnection(false);
      
      // Clear pending OAuth params to allow fresh OAuth attempt
      setPendingOAuthParams(null);
      
      // Clear the pending OAuth marker
      sessionStorage.removeItem('pending-oauth-provider');
      
      // Reset processing refs to allow new OAuth flow
      processingOAuthRef.current = false;
      
      // Reset connecting state
      setIsConnecting(false);
      
      // Notify parent that connection was cancelled
      onConfigChange?.(false);
    };
    
    window.addEventListener('password-dialog-cancelled', handlePasswordCancelled);
    return () => window.removeEventListener('password-dialog-cancelled', handlePasswordCancelled);
  }, [onConfigChange]);

  // Auto-retry connection when masterKey becomes available after password entry
  useEffect(() => {
    if (masterKey && pendingConnection && !isConnecting) {
      console.log('✅ [Dropbox] Master key now available, auto-retrying connection');
      setPendingConnection(false);
      // Small delay to ensure React has fully updated
      setTimeout(() => {
        handleConnect();
      }, 100);
    }
  }, [masterKey, pendingConnection, isConnecting]);

  // Listen for encryption-initialized event to process pending connections
  useEffect(() => {
    const handleEncryptionInitialized = (event: CustomEvent) => {
      if (pendingConnection && event.detail.hasMasterKey && !isConnecting) {
        console.log('🔑 [Dropbox] Encryption initialized - processing pending connection');
        const key = storageServiceV2.getMasterKey();
        if (key) {
          setPendingConnection(false);
          setTimeout(() => handleConnect(), 100);
        }
      }
    };
    
    window.addEventListener('encryption-initialized', handleEncryptionInitialized as EventListener);
    return () => window.removeEventListener('encryption-initialized', handleEncryptionInitialized as EventListener);
  }, [pendingConnection, isConnecting]);

  // Load credentials from storage (E2E encrypted or Simple Mode)
  useEffect(() => {
    const loadCredentials = async () => {
      // DEBUG: Log credential loading state for debugging persistence issues
      if (import.meta.env.DEV) {
        console.log('📦 [Dropbox] loadCredentials called', {
          isConnectedViaManager: connectionStateManager.isConnected('Dropbox'),
          isExplicitlyDisabled: connectionStateManager.isExplicitlyDisabled('Dropbox'),
          encryptionMode: getEncryptionMode(),
          hasMasterKey: !!masterKey,
          hasSimpleModeCredentials: !!SimpleModeCredentialStorage.loadDropboxCredentials(),
          hasE2ECredentials: CloudCredentialStorage.hasCredentials('dropbox'),
        });
      }
      
      // CRITICAL: Check ConnectionStateManager first - it's the single source of truth
      if (connectionStateManager.isConnected('Dropbox')) {
        if (masterKey && deferred.current) {
          const service = deferred.current;
          deferred.current = null;
          try {
            await service.persist(masterKey);
          } catch {
            toast({ title: t('storage.connectionFailed'), variant: 'destructive' });
          }
        }
        if (import.meta.env.DEV) console.log('🔗 [Dropbox] Already connected via ConnectionStateManager, skipping credential load');
        setIsConnected(true);
        credentialsLoadedRef.current = true;
        // FIX: Do NOT call onConfigChange here - this is a remount, not a new connection
        // The parent already subscribes to ConnectionStateManager for state updates
        return;
      }
      
      // CRITICAL: Skip if explicitly disabled (user previously disconnected)
      if (connectionStateManager.isExplicitlyDisabled('Dropbox')) {
        if (import.meta.env.DEV) console.log('🚫 [Dropbox] Explicitly disabled, skipping credential load');
        return;
      }
      
      // Skip if already loaded AND still connected
      // IMPORTANT: If masterKey just became available, allow retry even if previously loaded
      if (credentialsLoadedRef.current && isConnected) {
        return;
      }
      
      try {
        const service = await restoreDropbox(masterKey);
        if (!service) return;
        if (connectionStateManager.isConnected('Dropbox')) return;
        connectionStateManager.registerProvider('Dropbox', service);
        storageServiceV2.enableSync();
        credentialsLoadedRef.current = true;
        setIsConnected(true);
        onConfigChange?.(true);
      } catch (error) {
        if (error instanceof DropboxAccountChange) setAccountChange(error);
        // Keep the existing binding and credentials on transient failures.
      }
    };

    loadCredentials();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [masterKey]); // Only re-run when masterKey changes, NOT onConfigChange

  // Store OAuth params if masterKey not available yet
  const [pendingOAuthParams, setPendingOAuthParams] = useState<{ code: string; state: string } | null>(null);

  // Listen for encryption-initialized event to process pending OAuth params
  useEffect(() => {
    const handleEncryptionInitialized = async (event: CustomEvent) => {
      if (pendingOAuthParams && event.detail.hasMasterKey) {
        if (import.meta.env.DEV) console.log('🔑 [Dropbox] Encryption initialized event - processing pending OAuth params');
        // CRITICAL FIX: Get the key directly from storageServiceV2, not from masterKey prop
        // The prop may not have updated yet due to async React state updates
        const key = storageServiceV2.getMasterKey();
        if (key && pendingOAuthParams) {
          processingOAuthRef.current = true;
          processedCodesRef.current.add(pendingOAuthParams.code);
          markOAuthCodeProcessed(pendingOAuthParams.code);
          setIsConnecting(true);
          
          try {
            // CRITICAL: Pass the key explicitly to ensure E2E credentials are saved correctly
            await exchangeCodeForTokens(pendingOAuthParams.code, pendingOAuthParams.state, key);
            setPendingOAuthParams(null);
            // Clear the pending OAuth marker on success
            sessionStorage.removeItem('pending-oauth-provider');
            cleanOAuthUrl();
          } catch (error) {
            console.error('🔴 [Dropbox] Failed to exchange pending OAuth tokens:', error);
            setPendingOAuthParams(null);
            // Clear the pending OAuth marker on error
            sessionStorage.removeItem('pending-oauth-provider');
            if (!isSigningOut()) {
              toast({
                title: t('storage.connectionFailed'),
                description: t('storage.dropboxAuthFailed'),
                variant: "destructive",
              });
            }
          } finally {
            setIsConnecting(false);
            processingOAuthRef.current = false;
          }
        }
      }
    };
    
    window.addEventListener('encryption-initialized', handleEncryptionInitialized as EventListener);
    return () => window.removeEventListener('encryption-initialized', handleEncryptionInitialized as EventListener);
  }, [pendingOAuthParams, t, toast]);

  // CRITICAL: Listen for encryption-pending-oauth event
  // This fires when user enters password but we're waiting for OAuth completion
  // In this state, we should proceed with token exchange - onCloudProviderConnected will handle key derivation
  useEffect(() => {
    const handleEncryptionPendingOAuth = async () => {
      // Only proceed if we have pending OAuth params to process
      if (!pendingOAuthParams) {
        if (import.meta.env.DEV) console.log('🔍 [Dropbox] encryption-pending-oauth received but no pending params');
        return;
      }
      
      // Check if already processing
      if (processingOAuthRef.current) {
        if (import.meta.env.DEV) console.log('🔍 [Dropbox] encryption-pending-oauth - already processing');
        return;
      }
      
      // Check if code already processed
      if (isOAuthCodeProcessed(pendingOAuthParams.code) || processedCodesRef.current.has(pendingOAuthParams.code)) {
        if (import.meta.env.DEV) console.log('⏭️ [Dropbox] encryption-pending-oauth - code already processed');
        setPendingOAuthParams(null);
        return;
      }
      
      if (import.meta.env.DEV) {
        console.log('🔑 [Dropbox] encryption-pending-oauth received - processing OAuth now');
        console.log('   Password is stored in storageServiceV2, key will be derived after token exchange');
      }
      
      processingOAuthRef.current = true;
      processedCodesRef.current.add(pendingOAuthParams.code);
      markOAuthCodeProcessed(pendingOAuthParams.code);
      setIsConnecting(true);
      
      try {
        // Exchange tokens WITHOUT the master key
        // The exchangeCodeForTokens will:
        // 1. Exchange OAuth code for tokens
        // 2. Connect service to Dropbox (only needs access token)
        // 3. Call onCloudProviderConnected() which will:
        //    - Use pendingE2EPassword stored in storageServiceV2
        //    - Derive master key using cloud salt
        //    - Dispatch encryption-initialized with hasMasterKey: true
        // 4. After key is derived, save credentials with encryption
        
        // But wait - we need the key to save credentials!
        // The solution: pass null key, exchange tokens, connect service, 
        // then onCloudProviderConnected derives key, then we save credentials
        
        // Actually, we need to modify the approach:
        // Exchange tokens, connect service WITHOUT saving encrypted creds,
        // then onCloudProviderConnected gets the key, then save creds with key
        await exchangeCodeForTokensWithDeferredCredentials(pendingOAuthParams.code, pendingOAuthParams.state);
        setPendingOAuthParams(null);
        sessionStorage.removeItem('pending-oauth-provider');
        cleanOAuthUrl();
      } catch (error) {
        console.error('🔴 [Dropbox] Failed to process pending OAuth (deferred key):', error);
        setPendingOAuthParams(null);
        sessionStorage.removeItem('pending-oauth-provider');
        if (!isSigningOut()) {
          toast({
            title: t('storage.connectionFailed'),
            description: t('storage.dropboxAuthFailed'),
            variant: "destructive",
          });
        }
      } finally {
        setIsConnecting(false);
        processingOAuthRef.current = false;
      }
    };
    
    window.addEventListener('encryption-pending-oauth', handleEncryptionPendingOAuth);
    return () => window.removeEventListener('encryption-pending-oauth', handleEncryptionPendingOAuth);
  }, [pendingOAuthParams, t, toast]);

  // CRITICAL: Process pending OAuth when masterKey prop becomes available
  // This handles the case where password is entered AFTER OAuth redirect stored params
  useEffect(() => {
    const processPendingWithNewKey = async () => {
      // Exit early if no pending params or no masterKey
      if (!pendingOAuthParams || !masterKey) return;
      
      // Check if already processing
      if (processingOAuthRef.current) return;
      
      // Check if code already processed
      if (isOAuthCodeProcessed(pendingOAuthParams.code) || processedCodesRef.current.has(pendingOAuthParams.code)) {
        if (import.meta.env.DEV) console.log('⏭️ [Dropbox] Master key available but code already processed');
        setPendingOAuthParams(null);
        return;
      }
      
      if (import.meta.env.DEV) console.log('🔑 [Dropbox] Master key now available via props - processing pending OAuth');
      
      processingOAuthRef.current = true;
      processedCodesRef.current.add(pendingOAuthParams.code);
      markOAuthCodeProcessed(pendingOAuthParams.code);
      setIsConnecting(true);
      
      try {
        await exchangeCodeForTokens(pendingOAuthParams.code, pendingOAuthParams.state, masterKey);
        setPendingOAuthParams(null);
        sessionStorage.removeItem('pending-oauth-provider');
        cleanOAuthUrl();
      } catch (error) {
        console.error('🔴 [Dropbox] Token exchange failed (masterKey prop change):', error);
        setPendingOAuthParams(null);
        if (!isSigningOut()) {
          toast({
            title: t('storage.connectionFailed'),
            description: t('storage.dropboxAuthFailed'),
            variant: "destructive",
          });
        }
      } finally {
        setIsConnecting(false);
        processingOAuthRef.current = false;
      }
    };
    
    processPendingWithNewKey();
  }, [masterKey, pendingOAuthParams, t, toast]);

  // Handle OAuth redirect with master key dependency
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const code = params.get("code");
    const state = params.get("state");
    const error = params.get("error");
    
    // EARLY EXIT: If no OAuth params in URL and no pending params, nothing to do
    if (!code && !error && !pendingOAuthParams) {
      return;
    }
    
    // Guard against multiple simultaneous processing
    if (processingOAuthRef.current) {
      if (import.meta.env.DEV) console.log('🔍 [Dropbox] handleOAuthRedirect - already processing, skipping');
      return;
    }
    
    // Increment call counter for debugging
    oauthCallCountRef.current += 1;
    
    const handleOAuthRedirect = async () => {
      // First, check if we have pending OAuth params from previous attempt
      if (pendingOAuthParams && masterKey) {
        // Check if already processed this code (sessionStorage persists across reloads)
        if (isOAuthCodeProcessed(pendingOAuthParams.code) || processedCodesRef.current.has(pendingOAuthParams.code)) {
          console.log('⏭️ [Dropbox] Code already processed (persisted), skipping');
          setPendingOAuthParams(null);
          cleanOAuthUrl();
          return;
        }
        
        if (import.meta.env.DEV) console.log('🔑 [Dropbox] Processing pending OAuth params now that master key is available');
        processingOAuthRef.current = true;
        processedCodesRef.current.add(pendingOAuthParams.code);
        markOAuthCodeProcessed(pendingOAuthParams.code);
        setIsConnecting(true);
        
        try {
          await exchangeCodeForTokens(pendingOAuthParams.code, pendingOAuthParams.state);
          setPendingOAuthParams(null);
          cleanOAuthUrl();
        } catch (error) {
          console.error('🔴 [Dropbox] Token exchange failed:', error);
          setPendingOAuthParams(null);
          if (!isSigningOut()) {
            toast({
              title: t('storage.connectionFailed'),
              description: t('storage.dropboxAuthFailed'),
              variant: "destructive",
            });
          }
        } finally {
          setIsConnecting(false);
          processingOAuthRef.current = false;
        }
        return;
      }

      const errorDescription = params.get('error_description');
      
      // Handle OAuth errors
      if (error) {
        // Only handle if this is a Dropbox-related error
        const provider = state ? getProviderFromState(state) : null;
        if (provider && provider !== 'dropbox') {
          console.log(`⏭️ [Dropbox] Skipping error handling - belongs to ${provider}`);
          return;
        }
        console.log('🧹 [Dropbox] Cleaning OAuth URL immediately');
        cleanOAuthUrl();
        const safeMessage = errorDescription?.includes('access_denied') 
          ? t('providers.oauth.accessDenied')
          : t('providers.oauth.authFailed');
        toast({
          title: t('storage.oauthError'),
          description: safeMessage,
          variant: "destructive",
        });
        return;
      }
      
      // Process OAuth callback
      if (code && state) {
        // Check if this callback is for Dropbox
        const provider = getProviderFromState(state);
        if (provider !== 'dropbox') {
          console.log(`⏭️ [Dropbox] Skipping OAuth callback - belongs to ${provider}`);
          return;
        }
        
        // Clean URL immediately after confirming this is for us
        console.log('🧹 [Dropbox] Cleaning OAuth URL immediately');
        cleanOAuthUrl();
        
        // Check if already processed this code (sessionStorage persists across reloads)
        if (isOAuthCodeProcessed(code) || processedCodesRef.current.has(code)) {
          console.log('⏭️ [Dropbox] Code already processed (persisted), skipping');
          return;
        }
        
        const encryptionMode = getEncryptionMode();
        console.log('🔍 [Dropbox] OAuth callback detected, mode:', encryptionMode, 'masterKey:', !!masterKey);
        
        // In E2E mode, require master key
        if (encryptionMode === 'e2e' && !masterKey) {
          // CRITICAL FIX: Check for session markers that survive page reload
          // storageServiceV2.isPendingOAuth is in-memory and resets after reload
          // But session storage markers persist - use them to detect onboarding OAuth return
          // CRITICAL: Also check hasStoredPassword() - this survives page reload when session markers might be cleared
          const { hasStoredPassword } = await import('@/utils/passwordStorage');
          const isOnboardingOAuthReturn = 
            sessionStorage.getItem('onboarding-oauth-in-progress') !== null ||
            sessionStorage.getItem('onboarding-pending-oauth') !== null ||
            sessionStorage.getItem('pending-oauth-provider') !== null ||
            hasStoredPassword(); // Password persists in localStorage even when session markers are cleared
          
          if (storageServiceV2.isPendingOAuth || isOnboardingOAuthReturn) {
            if (import.meta.env.DEV) console.log('🔑 [Dropbox] Detected onboarding OAuth return - proceeding with deferred credentials');
            processingOAuthRef.current = true;
            processedCodesRef.current.add(code);
            markOAuthCodeProcessed(code);
            setIsConnecting(true);
            
            try {
              await exchangeCodeForTokensWithDeferredCredentials(code, state);
            } catch (error) {
              console.error('🔴 [Dropbox] Token exchange failed (pending-oauth):', error);
              if (!isSigningOut()) {
                toast({
                  title: t('storage.connectionFailed'),
                  description: t('storage.dropboxAuthFailed'),
                  variant: "destructive",
                });
              }
            } finally {
              setIsConnecting(false);
              processingOAuthRef.current = false;
            }
            return;
          }
          
          // CRITICAL: Check if initialization is already in progress
          // If so, just wait - don't request password again
          if (storageServiceV2.isInitializationInProgress) {
            console.log('🔄 [Dropbox] Initialization in progress - waiting instead of requesting password');
            setPendingOAuthParams({ code, state });
            // DON'T dispatch require-password - just wait for masterKey prop to update
            return;
          }
          
          // Also check if master key already exists in storage service (might not have propagated yet)
          const existingKey = storageServiceV2.getMasterKey();
          if (existingKey) {
            if (import.meta.env.DEV) console.log('🔑 [Dropbox] Master key exists in storageService - processing immediately');
            // Process with existing key
            processingOAuthRef.current = true;
            processedCodesRef.current.add(code);
            markOAuthCodeProcessed(code);
            setIsConnecting(true);
            try {
              await exchangeCodeForTokens(code, state, existingKey);
            } catch (error) {
              console.error('🔴 [Dropbox] Token exchange failed:', error);
              if (!isSigningOut()) {
                toast({
                  title: t('storage.connectionFailed'),
                  description: t('storage.dropboxAuthFailed'),
                  variant: "destructive",
                });
              }
            } finally {
              setIsConnecting(false);
              processingOAuthRef.current = false;
            }
            return;
          }
          
          console.log('🔒 [Dropbox] E2E mode but master key not available - storing params');
          setPendingOAuthParams({ code, state });
          
          // CRITICAL: Signal to storageServiceV2 that there's pending OAuth
          // This marker persists after URL cleanup so initialization can detect it
          sessionStorage.setItem('pending-oauth-provider', 'dropbox');
          
          // CRITICAL: Use centralized password request (checks if actually needed first)
          import('@/services/encryptionStateManager').then(({ encryptionStateManager }) => {
            encryptionStateManager.requestPasswordIfNeeded('DropboxSync-OAuth');
          });
          onConfigChange?.(true);
          return;
        }
        
        // Simple mode or E2E with key - process immediately
        console.log('🚀 [Dropbox] Processing OAuth code immediately');
        processingOAuthRef.current = true;
        processedCodesRef.current.add(code);
        markOAuthCodeProcessed(code);
        setIsConnecting(true);
        
        try {
          await exchangeCodeForTokens(code, state);
        } catch (error) {
          console.error('🔴 [Dropbox] Token exchange failed:', error);
          if (!isSigningOut()) {
            const safeMessage = error instanceof Error && error.message?.includes('OAuth') 
              ? t('providers.oauth.dropboxAuthFailed')
              : t('providers.dropbox.connectionFailed');
            toast({
              title: t('storage.connectionFailed'),
              description: safeMessage,
              variant: "destructive",
            });
          }
        } finally {
          setIsConnecting(false);
          processingOAuthRef.current = false;
        }
      }
    };

    handleOAuthRedirect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [masterKey, pendingOAuthParams]);

  const completeAuthorization = async (
    tokens: TokenResponse, key: CryptoKey | null, session: ReturnType<typeof dropboxSession>,
  ) => {
    const service = new DropboxService();
    try {
      await service.connect({
        provider: 'dropbox',
        accountId: tokens.account_id,
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        expiresAt: Date.now() + tokens.expires_in * 1000,
      }, key, false, session);
    } catch (error) {
      if (!(error instanceof DropboxAccountChange)) throw error;
      if (!error.owner) finishLink.current = () => registerAuthorization(service, key);
      setAccountChange(error);
      return;
    }
    await registerAuthorization(service, key);
  };

  const registerAuthorization = async (service: DropboxService, key: CryptoKey | null) => {
    connectionStateManager.registerProvider('Dropbox', service);
    storageServiceV2.enableSync();

    if (isE2EEnabled() && !key) {
      // Deferred onboarding needs read access to the verified account's key.
      const { retrievePassword } = await import('@/utils/passwordStorage');
      const result = await storageServiceV2.onCloudProviderConnected(await retrievePassword());
      if (result.requiresPassword) {
        deferred.current = service;
        onRequirePassword?.();
        return;
      }
      await service.persist(storageServiceV2.getMasterKey());
    }
    service.assertCurrentAccount();
    for (const flag of ['onboarding-in-progress', 'onboarding-provider', 'onboarding-encryption-mode',
      'onboarding-pending-oauth', 'pending-oauth-provider']) sessionStorage.removeItem(flag);
    setIsConnected(true);
    credentialsLoadedRef.current = true;
    onConfigChange?.(true, true);
    if (sessionStorage.getItem('onboarding-oauth-in-progress')) {
      window.dispatchEvent(new CustomEvent('onboarding-oauth-complete'));
      sessionStorage.removeItem('onboarding-oauth-in-progress');
    }
    queueMicrotask(() => window.dispatchEvent(new CustomEvent('trigger-sync')));
    toast({
      title: t('storage.dropboxConnected'),
      description: connectionStateManager.isPrimaryProvider('Dropbox')
        ? t('storage.readyForSync') : t('storage.connectedAsBackup'),
    });
  };

  const exchangeCodeForTokens = async (code: string, state: string, key = masterKey) => {
    const session = dropboxSession();
    const verifier = retrievePKCEVerifier('dropbox', state);
    if (!verifier || !isDropboxConfigured()) throw new Error('Dropbox authorization expired');
    const response = await fetch('https://api.dropboxapi.com/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: oauthConfig.dropbox.clientId,
        redirect_uri: getOAuthRedirectUri('dropbox'),
        grant_type: 'authorization_code',
        code_verifier: verifier,
      }),
    });
    if (!response.ok) throw new Error('Dropbox authorization failed');
    await completeAuthorization(validateTokenResponse(await response.json()), key, session);
  };

  const exchangeCodeForTokensWithDeferredCredentials = (code: string, state: string) =>
    exchangeCodeForTokens(code, state, null);

  const handleNativeOAuth = async (clientId: string) => {
    setIsConnecting(true);
    try {
      const session = dropboxSession();
      const { AuthService } = await import('@/services/authService');
      const result = await AuthService.getInstance().authenticate({
        provider: 'dropbox',
        clientId,
        authUrl: 'https://www.dropbox.com/oauth2/authorize',
        tokenUrl: 'https://api.dropboxapi.com/oauth2/token',
        scopes: [],
        redirectUri: getOAuthRedirectUri('dropbox'),
      });
      if (!result.success || !result.tokens) throw new Error('Dropbox authorization failed');
      await completeAuthorization(result.tokens, masterKey ?? storageServiceV2.getMasterKey(), session);
    } catch {
      if (!isSigningOut()) {
        toast({ title: t('storage.connectionFailed'), description: t('storage.dropboxAuthFailed'), variant: 'destructive' });
      }
    } finally {
      setIsConnecting(false);
    }
  };

  useEffect(() => {
    if (sessionStorage.getItem('start-native-dropbox')) {
      sessionStorage.removeItem('start-native-dropbox');
      void handleNativeOAuth(oauthConfig.dropbox.clientId);
    }
    // Consume this one-shot marker only on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleConnect = async () => {
    const clientId = oauthConfig.dropbox.clientId;
    
    if (!isDropboxConfigured()) {
      toast({
        title: t('storage.configError'),
        description: t('storage.dropboxClientIdMissing'),
        variant: "destructive",
      });
      return;
    }

    const currentMode = getEncryptionMode();
    
    // In E2E mode, require master key
    if (currentMode === 'e2e' && !masterKey) {
      console.log('🔐 [Dropbox] Master key required for E2E mode - setting pending connection');
      // CRITICAL: Clear disabled status to allow reconnection after disconnect
      connectionStateManager.enableProvider('Dropbox');
      setPendingConnection(true);
      onRequirePassword?.();
      return;
    }
    
    // In Simple mode, proceed without master key
    if (currentMode === 'simple') {
      console.log('✅ Simple mode - proceeding without encryption');
    }

    // SECURITY: Rate limit OAuth attempts
    if (!getPlatformInfo().isWeb) {
      await handleNativeOAuth(clientId);
      return;
    }

    if (!checkOAuthRateLimit('dropbox')) {
      toast({
        title: t('storage.tooManyAttempts'),
        description: t('storage.waitBeforeRetry'),
        variant: "destructive",
      });
      return;
    }

    // Web OAuth flow (uses window.location.href redirect)
    try {
      // Generate PKCE parameters
      const codeVerifier = generateCodeVerifier();
      const codeChallenge = await generateCodeChallenge(codeVerifier);
      const state = generateOAuthState('dropbox');
      
      // Store PKCE verifier and state in memory (privacy-first)
      storePKCEVerifier('dropbox', codeVerifier, state);
      
      const redirectUri = getOAuthRedirectUri('dropbox');
      console.log('🔐 [Dropbox] Auth redirect URI:', redirectUri);
      const authUrl = `https://www.dropbox.com/oauth2/authorize?` +
        `client_id=${encodeURIComponent(clientId)}&` +
        `response_type=code&` +
        `redirect_uri=${encodeURIComponent(redirectUri)}&` +
        `${dropboxAuthorizationParams()}&` +
        `state=${encodeURIComponent(state)}&` +
        `code_challenge=${encodeURIComponent(codeChallenge)}&` +
        `code_challenge_method=S256`;
      
      // Preserve settings dialog state before OAuth redirect
      sessionStorage.setItem('settings-dialog-open', 'true');
      // Mark that Dropbox just connected to prevent immediate rate-limited sync
      sessionStorage.setItem('dropbox-just-connected', Date.now().toString());
      
      window.location.href = authUrl;
    } catch (error) {
      toast({
        title: t('storage.connectionError'),
        description: error instanceof Error ? error.message : t('storage.dropboxConnectionFailed'),
        variant: "destructive",
      });
    }
  };

  const handleDisconnect = async () => {
    // Check for pending uploads and warn user
    const pendingCount = cloudStorageService.getUploadQueueSize('Dropbox');
    if (pendingCount > 0) {
      const confirmed = window.confirm(
        t('storage.pendingUploadsWarning', { count: pendingCount })
      );
      if (!confirmed) return;
    }
    
    if (import.meta.env.DEV) {
      console.log('🔌 Disconnecting Dropbox - clearing all credentials');
    }
    
    // CRITICAL STEP 1: Disable ALL sync operations BEFORE anything else
    // This prevents auto-sync from re-uploading entries during disconnect
    storageServiceV2.disableSync();
    
    // Invalidate in-flight refreshes before any await. The registered service
    // may have been created by startup restore, outside this component.
    deferred.current = null;
    const service = connectionStateManager.getProvider('Dropbox');
    const revoked = service?.disconnect?.();
    connectionStateManager.unregisterProvider('Dropbox');
    try {
      await revoked;
    } catch {
      // A stale tab cannot revoke the current session. Still finish local
      // cleanup and restore sync for any other connected provider.
    }

    // STEP 4: Check remaining providers AFTER unregistering to get accurate count
    const remainingProviders = connectionStateManager.getConnectedProviderNames();
    
    // CRITICAL STEP 5: Only reset encryption state if NO providers remain
    // Resetting when other providers are connected causes master key loss and decryption failures
    if (remainingProviders.length === 0) {
      storageServiceV2.resetEncryptionState(false, false, 'disconnect');
      if (import.meta.env.DEV) console.log('🔐 Reset encryption state - no providers remaining');
    } else {
      if (import.meta.env.DEV) console.log('🔐 Keeping encryption state - other providers still connected:', remainingProviders);
    }
    
    // STEP 5: Set local UI state
    setIsConnected(false);
    credentialsLoadedRef.current = false;
    onConfigChange?.(false);
    
    // STEP 8: Re-enable sync ONLY if another provider is still connected
    // Note: remainingProviders already computed after unregister above
    if (remainingProviders.length > 0) {
      if (import.meta.env.DEV) {
        console.log('✅ Re-enabling sync - other providers still connected:', remainingProviders);
      }
      storageServiceV2.enableSync();
    } else {
      if (import.meta.env.DEV) {
        console.log('ℹ️ Sync remains disabled - no other providers connected');
      }
    }
    
    toast({
      title: t('storage.disconnected'),
      description: t('storage.dropboxDisconnected')
    });
  };

  if (accountChange) {
    const cancel = () => {
      if (isConnecting) return;
      finishLink.current = null;
      accountChange.cancel();
      if (accountChange.owner) sessionStorage.setItem('dropbox-choose-account', 'true');
      setAccountChange(null);
    };
    const choose = async (choice: 'switch' | 'move' | 'link') => {
      setIsConnecting(true);
      try {
        await accountChange.select(choice);
        if (choice === 'link') {
          const finish = finishLink.current;
          finishLink.current = null;
          setAccountChange(null);
          await finish();
          setIsConnecting(false);
          return;
        }
        sessionStorage.removeItem('onboarding-pending-oauth');
        sessionStorage.removeItem('onboarding-oauth-in-progress');
        sessionStorage.removeItem('pending-oauth-provider');
        sessionStorage.setItem('settings-dialog-open', 'true');
        window.location.reload();
      } catch {
        toast({ title: t('storage.connectionFailed'), description: t('storage.dropboxConnectionFailed'), variant: 'destructive' });
        setIsConnecting(false);
      }
    };
    return (
      <AlertDialog open onOpenChange={open => { if (!open) cancel(); }}>
        <AlertDialogContent className="max-h-[90dvh] overflow-y-auto">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t(accountChange.owner ? 'storage.dropboxAccount.title' : 'storage.dropboxAccount.linkTitle')}
            </AlertDialogTitle>
            <AlertDialogDescription className="[overflow-wrap:anywhere]">
              {accountChange.owner ? (
                <>
                  {t('storage.dropboxAccount.owner', { owner: accountChange.owner })}
                  <br />{t('storage.dropboxAccount.selected', { account: accountChange.selected })}
                </>
              ) : t('storage.dropboxAccount.linkHint', { account: accountChange.selected })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {accountChange.owner ? (
            <>
              {(['switch', 'move'] as const).map(action => (action === 'switch' || accountChange.canMove) && (
                <Button key={action} variant="outline" className="h-auto flex-col items-start whitespace-normal py-3 text-left"
                  disabled={isConnecting} onClick={() => choose(action)}>
                  <span>{t(`storage.dropboxAccount.${action}Label`)}</span>
                  <span className="font-normal text-muted-foreground">{t(`storage.dropboxAccount.${action}Hint`)}</span>
                </Button>
              ))}
              <p className="text-sm text-muted-foreground">{t('storage.dropboxAccount.reconnect')}</p>
            </>
          ) : (
            <Button disabled={isConnecting} onClick={() => choose('link')}>
              {t('storage.dropboxAccount.linkLabel')}
            </Button>
          )}
          <AlertDialogCancel disabled={isConnecting}>{t('common.cancel')}</AlertDialogCancel>
        </AlertDialogContent>
      </AlertDialog>
    );
  }

  if (!isConnected) {
    return (
      <Card className="rounded-2xl border-border bg-card p-5 shadow-soft sm:p-6 space-y-4">
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl bg-muted" aria-hidden="true">
            <DropboxIcon className="text-foreground" />
          </span>
          <h3 className="min-w-0 text-base font-medium leading-snug">{t('storage.dropbox')}</h3>
        </div>
        <p className="text-sm text-muted-foreground">
          {t('storage.dropboxDesc')}
        </p>

        {import.meta.env.DEV && (
          <div role="alert" className="notice">
            <AlertCircle aria-hidden="true" />
            <div className="min-w-0">
              <strong className="font-medium">{t('storage.devMode')}:</strong> {t('storage.dropboxDevInstructions')}
            </div>
          </div>
        )}

        {getEncryptionMode() === 'simple' && (
          <div role="alert" className="notice notice-warning">
            <AlertCircle aria-hidden="true" />
            <div className="min-w-0">
              <strong className="font-medium">{t('storage.simpleMode')}:</strong> {t('storage.dropboxSimpleModeWarning')}
            </div>
          </div>
        )}

        <Button
          onClick={handleConnect}
          disabled={isConnecting}
          className="w-full sm:w-auto"
        >
          <ExternalLink className="mr-2 h-4 w-4" aria-hidden="true" />
          {isConnecting ? t('storage.connecting') : t('storage.connectDropbox')}
        </Button>
      </Card>
    );
  }

  return (
    <Card className="rounded-2xl border-border bg-card p-5 shadow-soft sm:p-6 space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl bg-muted" aria-hidden="true">
            <DropboxIcon className="text-foreground" />
          </span>
          <div className="min-w-0 space-y-1">
            <h3 className="text-base font-medium leading-snug">{t('storage.dropbox')}</h3>
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
              <span className="inline-flex items-center gap-1.5 text-sm font-medium text-diagnostic-success">
                <CheckCircle className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
                {t('storage.connected')}
              </span>
              {isPrimaryLocal && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Badge className="gap-1 font-medium">
                      <Star className="h-3 w-3" aria-hidden="true" />
                      {t('storage.activeSync')}
                    </Badge>
                  </TooltipTrigger>
                  <TooltipContent>
                    {t('storage.activeSyncDesc')}
                  </TooltipContent>
                </Tooltip>
              )}
              {!isPrimaryLocal && connectionStateManager.getConnectedProviderNames().length > 1 && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Badge variant="outline" className="border-dashed font-medium text-muted-foreground">
                      {t('storage.inactiveSync')}
                    </Badge>
                  </TooltipTrigger>
                  <TooltipContent>
                    {t('storage.inactiveSyncDesc')}
                  </TooltipContent>
                </Tooltip>
              )}
            </div>
          </div>
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={handleDisconnect}
          className="-ml-3 min-h-10 self-start text-destructive hover:bg-destructive/10 hover:text-destructive sm:ml-0 sm:min-h-9"
        >
          {t('storage.disconnect')}
        </Button>
      </div>
      <p className="text-sm text-muted-foreground">
        {isPrimaryLocal
          ? t('storage.dropboxSyncActive')
          : t('storage.providerConnectedInactive')
        }
      </p>
    </Card>
  );
};
