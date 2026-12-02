import type { Metadata } from 'next';
import DashboardView from '@/app/category-manager/dashboard/DashboardView';

export const metadata: Metadata = {
  title: 'Dashboard | Admin',
  description: 'Executive KPI metrics, live database pipeline trends, and activity tracking',
};

export default function AdminDashboardPage() {
  return <DashboardView />;
}
