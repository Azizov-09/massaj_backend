import { ConflictException, InternalServerErrorException } from '@nestjs/common';
import { ChildStatus, Gender } from '@prisma/client';

export interface ChildGuardianLink {
  id: string;
  parentId: string;
  isPrimary: boolean;
}

export interface ChildParentJoinRecord {
  id: string;
  childId: string;
  parentId: string;
  relationship: string;
  isPrimary: boolean;
  child: {
    id: string;
    firstName: string;
    lastName: string;
    birthDate: Date;
    gender: Gender;
    status: ChildStatus;
    address: string | null;
    notes: string | null;
    createdAt: Date;
    updatedAt: Date;
    parents?: ChildGuardianLink[];
  } | null;
}

export interface PresentedParentChild {
  id: string;
  childId: string;
  parentId: string;
  primaryParentId: string | null;
  childParentId: string;
  relationship: string;
  isPrimary: boolean;
  firstName: string;
  lastName: string;
  fullName: string;
  birthDate: Date;
  dateOfBirth: Date;
  gender: Gender;
  status: ChildStatus;
  address: string | null;
  notes: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Resolves the canonical primary guardian for a child.
 * Throws ConflictException instead of silently choosing an arbitrary link
 * when multiple guardians exist without a single designated primary guardian.
 */
export function resolvePrimaryParentId(
  links: ChildGuardianLink[] | undefined,
  fallbackSingleLink?: ChildGuardianLink,
): string | null {
  const guardians =
    links && links.length > 0 ? links : fallbackSingleLink ? [fallbackSingleLink] : [];
  if (guardians.length === 0) return null;

  const primary = guardians.filter((link) => link.isPrimary);
  if (primary.length > 1) {
    throw new ConflictException({
      code: 'AMBIGUOUS_PRIMARY_GUARDIAN',
      message: 'Multiple primary guardians found for child; exactly one primary guardian is allowed',
    });
  }
  if (guardians.length > 1 && primary.length === 0) {
    throw new ConflictException({
      code: 'AMBIGUOUS_PRIMARY_GUARDIAN',
      message: 'Multiple guardians found for child without a designated primary guardian',
    });
  }
  if (primary.length === 1) return primary[0]!.parentId;
  return guardians[0]!.parentId;
}

/**
 * Presents a ChildParent join row as a flat Child DTO with explicit IDs
 * so ChildParent.id never replaces Child.id.
 */
export function presentLinkedChild(link: ChildParentJoinRecord): PresentedParentChild {
  if (!link.child) {
    throw new InternalServerErrorException('ChildParent relation is missing Child record');
  }
  const primaryParentId = resolvePrimaryParentId(link.child.parents, {
    id: link.id,
    parentId: link.parentId,
    isPrimary: link.isPrimary,
  });
  return {
    id: link.child.id,
    childId: link.child.id,
    parentId: link.parentId,
    primaryParentId,
    childParentId: link.id,
    relationship: link.relationship,
    isPrimary: link.isPrimary,
    firstName: link.child.firstName,
    lastName: link.child.lastName,
    fullName: `${link.child.firstName} ${link.child.lastName}`.trim(),
    birthDate: link.child.birthDate,
    dateOfBirth: link.child.birthDate,
    gender: link.child.gender,
    status: link.child.status,
    address: link.child.address,
    notes: link.child.notes,
    createdAt: link.child.createdAt,
    updatedAt: link.child.updatedAt,
  };
}
