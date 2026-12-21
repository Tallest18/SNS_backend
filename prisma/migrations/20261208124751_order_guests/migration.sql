-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "guests" JSONB NOT NULL DEFAULT '[]';
