import { BookOpen, Maximize2 } from 'lucide-react';
import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Modal } from './dialogs.tsx';
import tokenGitLab from './assets/sign-in/token-gitlab.png?no-inline';
import tokenPrism from './assets/sign-in/token-prism.png?no-inline';
import oauthGitLab from './assets/sign-in/oauth-gitlab.png?no-inline';
import oauthId from './assets/sign-in/oauth-id.png?no-inline';
import oauthPrism from './assets/sign-in/oauth-prism.png?no-inline';
import oauthConsent from './assets/sign-in/oauth-consent.png?no-inline';
import serverPrism from './assets/sign-in/server-prism.png?no-inline';
import serverGitLab from './assets/sign-in/server-gitlab.png?no-inline';
import pairPrism from './assets/sign-in/pair-prism.png?no-inline';
import pairBrowser from './assets/sign-in/pair-browser.png?no-inline';

export type SignInMethod = 'token' | 'oauth' | 'web' | 'pair';
type Screenshot = { src: string; alt: string };
type Step = { title: string; text: ReactNode; screenshot?: Screenshot };
type Guide = { label: string; intro: string; steps: Step[] };

const browserLogin: Step = {
  title: 'Authorize Prism in GitLab',
  text: <>Sign in to GitLab in the browser if prompted. If GitLab asks for permission, check the application name and your account, then select <strong>Authorize</strong>.</>,
  screenshot: { src: oauthConsent, alt: 'Example GitLab permission prompt with the application name and Authorize button' },
};

const guides: Record<SignInMethod, Guide> = {
  token: {
    label: 'Access token',
    intro: 'Connect Prism Desktop directly to your GitLab instance using a personal access token.',
    steps: [
      {
        title: 'Create a personal access token',
        text: <>In GitLab, open your avatar menu and select <strong>Edit profile</strong>. Under <strong>Access</strong>, open <strong>Personal access tokens</strong>. Select <strong>Generate token</strong>, then <strong>Legacy token</strong> if GitLab shows a choice.</>,
      },
      {
        title: 'Choose an expiration date and scope',
        text: <>Name the token, choose an expiration date and select <code>api</code> to read and edit, or <code>read_api</code> for read-only access. Generate the token and copy it while GitLab displays it.</>,
        screenshot: { src: tokenGitLab, alt: 'GitLab personal access token form with the token name, expiration date, api and read_api scopes' },
      },
      {
        title: 'Connect Prism Desktop',
        text: <>Open <strong>Connect directly to GitLab → Access token</strong>. Enter the base URL of your GitLab instance, paste the token into <strong>Personal access token</strong>, then select <strong>Connect to GitLab</strong>.</>,
        screenshot: { src: tokenPrism, alt: 'Prism Desktop access token tab showing the GitLab URL and personal access token fields' },
      },
    ],
  },
  oauth: {
    label: 'Desktop OAuth',
    intro: 'Connect Prism Desktop directly to GitLab. You can use an application ID from your GitLab administrator or register an application yourself.',
    steps: [
      {
        title: 'Register a public OAuth application',
        text: <>In GitLab, open <strong>Edit profile → Applications → Add new application</strong>. Give it a name such as <strong>Prism Desktop</strong>. Set the <strong>Redirect URI</strong> to <code>http://127.0.0.1:48173/auth/callback</code>, clear <strong>Confidential</strong>, select <code>api</code> and save the application.</>,
        screenshot: { src: oauthGitLab, alt: 'GitLab application form for Prism Desktop with the loopback redirect, Confidential unchecked and api selected' },
      },
      {
        title: 'Copy the Application ID',
        text: <>Under <strong>Your applications</strong>, open the application you just created. Use the copy button beside <strong>Application ID</strong>.</>,
        screenshot: { src: oauthId, alt: 'GitLab application details with the Application ID field and its copy button' },
      },
      {
        title: 'Start browser sign-in in Prism',
        text: <>Open <strong>Connect directly to GitLab → Browser sign-in</strong>. Enter your GitLab base URL, paste the ID into <strong>OAuth application ID</strong> and select <strong>Continue in browser</strong>.</>,
        screenshot: { src: oauthPrism, alt: 'Prism Desktop browser sign-in tab with the GitLab URL, Application ID and Continue in browser button' },
      },
      { ...browserLogin, text: <>{browserLogin.text} After GitLab confirms the connection, return to Prism Desktop.</> },
    ],
  },
  web: {
    label: 'Web sign-in',
    intro: 'Use the Prism server URL provided by your team. The server administrator sets up the GitLab application for the team.',
    steps: [
      {
        title: 'Open Prism in your browser',
        text: <>Go to your team’s Prism URL and select <strong>Sign in with GitLab</strong>. Prism redirects you to the GitLab instance configured by your team.</>,
        screenshot: { src: serverPrism, alt: 'Prism web sign-in card with the Sign in with GitLab button' },
      },
      { ...browserLogin, text: <>{browserLogin.text} GitLab returns you to the Prism workspace in the browser.</> },
    ],
  },
  pair: {
    label: 'Desktop via server',
    intro: 'Use this mode when your Prism Desktop build is configured for your team’s Prism server.',
    steps: [
      {
        title: 'Start the connection in Prism Desktop',
        text: <>Select <strong>Connect through Prism server</strong>, then <strong>Sign in with GitLab</strong>. Prism displays a six-digit code and opens the browser. Sign in to GitLab if prompted and approve your team’s Prism application if GitLab asks.</>,
        screenshot: { src: pairPrism, alt: 'Prism Desktop waiting for browser sign-in and displaying the example pairing code 123456' },
      },
      {
        title: 'Check the two codes and connect',
        text: <>Confirm that the account is yours and that the browser shows the same code as Prism Desktop. Select <strong>Connect desktop</strong>, then return to the desktop app. If the request expires, start sign-in again in Prism.</>,
        screenshot: { src: pairBrowser, alt: 'Browser pairing page showing example code 123456, the account and the Connect desktop button' },
      },
    ],
  },
};

export function SignInHelpLauncher({ initial }: { initial: SignInMethod }) {
  const [open, setOpen] = useState(false);
  return <>
    <button className="text-link sign-in-help-link" type="button" onClick={() => setOpen(true)}><BookOpen size={15} aria-hidden="true" /> Sign-in help</button>
    {open && <SignInHelp initial={initial} close={() => setOpen(false)} />}
  </>;
}

function SignInHelp({ initial, close }: { initial: SignInMethod; close: () => void }) {
  const [method, setMethod] = useState(initial);
  const [zoom, setZoom] = useState<Screenshot>();
  const content = useRef<HTMLDivElement>(null);
  const guide = guides[method];
  const screenshot = (image: Screenshot) => <figure className="sign-in-screenshot">
    <img src={image.src} alt={image.alt} loading="lazy" />
    <button className="text-link" aria-label={`View full size of ${image.alt}`} type="button" onClick={() => setZoom(image)}>
      <Maximize2 size={14} aria-hidden="true" /> View full size
    </button>
  </figure>;
  return <>
    <Modal title="Sign-in help" close={close} width="sign-in-guide">
      <div className="modal-body sign-in-guide-content" ref={content}>
        <nav className="sign-in-methods" aria-label="Sign-in methods">
          {(Object.keys(guides) as SignInMethod[]).map(key => <button className="button" type="button" key={key}
            aria-pressed={method === key} onClick={() => {
              setMethod(key);
              content.current?.closest('dialog')?.scrollTo(0, 0);
            }}>{guides[key].label}</button>)}
        </nav>
        <p className="muted">{guide.intro}</p>
        <ol className="sign-in-steps">
          {guide.steps.map(step => <li key={step.title}><h3>{step.title}</h3><p>{step.text}</p>
            {step.screenshot && screenshot(step.screenshot)}</li>)}
        </ol>
        {method === 'web' && <details className="sign-in-admin">
          <summary>Set up sign-in on a Prism server</summary>
          <p>In GitLab, create an application with <strong>Confidential</strong> enabled and the <code>api</code> scope. Set the redirect URI to your public Prism URL followed by <code>/api/auth/callback</code>. Configure <code>PRISM_APP_URL</code>, <code>GITLAB_URL</code>, <code>GITLAB_CLIENT_ID</code> and <code>GITLAB_CLIENT_SECRET</code> on the Prism server.</p>
          {screenshot({ src: serverGitLab, alt: 'GitLab OAuth application form showing Confidential enabled and the Prism server callback URL' })}
        </details>}
      </div>
    </Modal>
    {zoom && <Modal title="Screenshot" close={() => setZoom(undefined)} width="sign-in-screenshot-modal">
      <div className="sign-in-image-scroll" tabIndex={0} aria-label="Full-size screenshot"><img src={zoom.src} alt={zoom.alt} /></div>
    </Modal>}
  </>;
}
