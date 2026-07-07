import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.voicechat.intercom',
  appName: '语音对讲',
  webDir: 'www',
  server: {
    androidScheme: 'https'
  },
  ios: {
    preferredContentMode: 'mobile',
    allowsLinkPreview: false,
    scrollEnabled: false,
  },
  backgroundColor: '#0a0a1a',
  plugins: {
    SplashScreen: {
      launchShowDuration: 2000,
      backgroundColor: '#0a0a1a',
      showSpinner: false,
    }
  }
};

export default config;
