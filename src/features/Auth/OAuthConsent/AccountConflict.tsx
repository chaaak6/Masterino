'use client';

import { Button, Flexbox, Text } from '@lobehub/ui';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import AuthCard from '@/features/AuthCard';
import { signOut } from '@/libs/better-auth/auth-client';
import type { OidcInteractionDetailsResponse } from '@/types/oidc';

type Props = NonNullable<OidcInteractionDetailsResponse['accountConflict']> & { uid: string };

const AccountConflict = ({ accountLabel, uid, userId }: Props) => {
  const { t } = useTranslation('oauth');
  const [pending, setPending] = useState<'continue' | 'switch'>();
  const [failed, setFailed] = useState(false);

  const switchAccount = async () => {
    setPending('switch');
    setFailed(false);
    try {
      // Keep the provider interaction until the selected web account is confirmed.
      const result = await signOut();
      if (result.error) throw result.error;
      const callbackUrl = '/oauth/consent/' + encodeURIComponent(uid);
      window.location.replace('/signin?' + new URLSearchParams({ callbackUrl }));
    } catch {
      setPending(undefined);
      setFailed(true);
    }
  };

  return (
    <AuthCard
      subtitle={t('login.conflict.description')}
      title={t('login.conflict.title')}
      footer={
        <form action="/oidc/consent" method="post" onSubmit={() => setPending('continue')}>
          <input name="uid" type="hidden" value={uid} />
          <input name="consent" type="hidden" value="accept" />
          <input name="confirmedAccountId" type="hidden" value={userId} />
          <Flexbox gap={12}>
            <Button
              block
              disabled={!!pending}
              htmlType="submit"
              loading={pending === 'continue'}
              size="large"
              type="primary"
            >
              {t('login.conflict.continue')}
            </Button>
            <Button
              block
              disabled={!!pending}
              htmlType="button"
              loading={pending === 'switch'}
              size="large"
              onClick={switchAccount}
            >
              {t('login.conflict.switch')}
            </Button>
            {failed && (
              <Text role="alert" type="danger">
                {t('login.conflict.switchFailed')}
              </Text>
            )}
          </Flexbox>
        </form>
      }
    >
      <Text fontSize={18} weight={500}>
        {accountLabel}
      </Text>
    </AuthCard>
  );
};

export default AccountConflict;
