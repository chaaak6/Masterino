'use client';

import { SignInEmailStep } from './SignInEmailStep';
import { SignInPasswordStep } from './SignInPasswordStep';
import { useSignIn } from './useSignIn';

const SignIn = () => {
  const {
    disableEmailPassword,
    disableEmailSignup,
    email,
    form,
    handleBackToEmail,
    handleIdentifier,
    handleForgotPassword,
    handleSignIn,
    handleSocialSignIn,
    handleGoToSignup,
    sendMagicLink,
    lastAuthProvider,
    loading,
    oAuthSSOProviders,
    serverConfigInit,
    socialLoading,
    step,
  } = useSignIn();

  return step === 'email' ? (
    <SignInEmailStep
      disableEmailPassword={disableEmailPassword}
      form={form as any}
      lastAuthProvider={lastAuthProvider}
      loading={loading}
      oAuthSSOProviders={oAuthSSOProviders}
      serverConfigInit={serverConfigInit}
      socialLoading={socialLoading}
      onIdentifier={handleIdentifier}
      onSignup={disableEmailSignup ? undefined : handleGoToSignup}
      onSocialSignIn={handleSocialSignIn}
    />
  ) : (
    <SignInPasswordStep
      email={email}
      form={form as any}
      loading={loading}
      onBackToEmail={handleBackToEmail}
      onForgotPassword={handleForgotPassword}
      onSendMagicLink={sendMagicLink}
      onSubmit={handleSignIn}
    />
  );
};

export default SignIn;
