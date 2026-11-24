import { All, Controller, GoneException, Patch, Post } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';

@ApiExcludeController()
@Controller()
export class RetiredRoutesController {
  private retired(): never {
    throw new GoneException(
      'Ushbu funksionallik 1 kishilik markaz modelida bekor qilingan (410 Gone)',
    );
  }

  // ── Specialist Portal Routes (Candidate c) ──
  @All('portals/specialist/my-children')
  specialistChildrenLegacy() {
    this.retired();
  }

  @All('specialist/my-children')
  specialistChildren() {
    this.retired();
  }

  @All('portals/specialist/my-attendances')
  specialistAttendancesLegacy() {
    this.retired();
  }

  @All('specialist/my-attendances')
  specialistAttendances() {
    this.retired();
  }

  @All('portals/specialist/my-assessments')
  specialistAssessmentsLegacy() {
    this.retired();
  }

  @All('specialist/my-assessments')
  specialistAssessments() {
    this.retired();
  }

  @All('portals/specialist/my-progress')
  specialistProgressLegacy() {
    this.retired();
  }

  @All('specialist/my-progress')
  specialistProgress() {
    this.retired();
  }

  // ── Specialist Management Routes (Candidate d) ──
  @Post('specialists')
  createSpecialist() {
    this.retired();
  }

  @Patch('specialists/:id')
  updateSpecialist() {
    this.retired();
  }

  @Patch('specialists/:id/status')
  updateSpecialistStatus() {
    this.retired();
  }

  @Post('specialists/:id/archive')
  archiveSpecialist() {
    this.retired();
  }

  @Post('specialists/:id/restore')
  restoreSpecialist() {
    this.retired();
  }
}
