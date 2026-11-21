import type { Metadata } from 'next';
import { Inter, JetBrains_Mono } from 'next/font/google';
import './globals.css';
import { wording } from '@/lib/model-labels';

const inter = Inter({ subsets: ['latin', 'latin-ext'], variable: '--font-inter', display: 'swap' });
const jetbrainsMono = JetBrains_Mono({ subsets: ['latin'], variable: '--font-jetbrains-mono', display: 'swap' });

export const metadata: Metadata = {
  title: 'CoverPilot | NexaSure proposal assistant',
  description: 'Voice co-browsing assistant for the NexaSure Flexi Shield proposal (NexaSure is a fictional AI-first digital insurance company), ' + wording('siteDescriptionTail'),
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className={`h-full ${inter.variable} ${jetbrainsMono.variable}`}>
      <body className="min-h-full flex flex-col antialiased selection:bg-purple-200 selection:text-purple-950">
        {children}
      </body>
    </html>
  );
}
