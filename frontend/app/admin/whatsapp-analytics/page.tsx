import type { Metadata } from 'next';
import WhatsAppAnalyticsView from '@/app/category-manager/whatsapp-analytics/WhatsAppAnalyticsView';

export const metadata: Metadata = {
  title: 'WhatsApp Analytics | Admin',
  description: 'Real-time conversational telemetry and bot analytics',
};

export default function AdminWhatsAppAnalyticsPage() {
  return <WhatsAppAnalyticsView />;
}
